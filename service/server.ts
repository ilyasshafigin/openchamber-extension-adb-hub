import { createServer } from "node:http";
import type { Batch, CaptureIdentity } from "../shared/logcat-protocol";
import { PACKAGES_CHANGED, PROJECT_APPS_CHANGED, SELECTION_CHANGED } from "../shared/protocol";
import { ApkInstaller } from "./apk";
import { Controller } from "./controller";
import { SafeError, type Executor } from "./executor";
import { CaptureConflict, LogcatController } from "./logcat-controller";
import { captureScreenshot } from "./screenshot";
import { ScreenshotClipboard } from "./screenshot-clipboard";

function captureIdentity(body: Record<string, unknown>): CaptureIdentity {
  const { instanceId, runId } = body;
  if (typeof instanceId !== "string" || typeof runId !== "number" || !Number.isSafeInteger(runId) || runId < 0) {
    throw new SafeError("Invalid capture identity.");
  }
  return { instanceId, runId };
}

export function createAdbHubServer(options: {
  token: string;
  executor: Executor;
  emit: (topic: string, data?: Batch) => Promise<unknown>;
  logcatPollMs?: number;
  screenshotClipboard?: Pick<ScreenshotClipboard, "remember" | "copy" | "dispose">;
}) {
  if (!options.token) throw new SafeError("Service token is not configured.");
  const controller = new Controller(options.executor);
  let recovering = false;
  let wifiBusy = false;
  const screenshotClipboard = options.screenshotClipboard ?? new ScreenshotClipboard();
  const packagesChanged = () => { void Promise.resolve().then(() => options.emit(PACKAGES_CHANGED)).catch(() => {}); };
  const installer = new ApkInstaller({
    executor: options.executor,
    transport: controller,
    onInstalled: packagesChanged,
  });
  const logcat = new LogcatController({ executor: options.executor, emit: options.emit, pollMs: options.logcatPollMs,
    captureSource: target => controller.captureSource(target),
    verifySimulatorCapture: (target, file, transportId) => controller.verifySimulatorCapture(target, file, transportId) });
  const server = createServer(async (req, res) => {
    const reply = (status: number, data: unknown) => {
      if (!res.destroyed) { res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }); res.end(JSON.stringify(data)); }
    };
    if (req.headers.authorization !== `Bearer ${options.token}`) { reply(401, { message: "Authorization required." }); req.resume(); return; }
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") { reply(200, {}); return; }
      if (req.method === "GET" && url.pathname === "/devices") {
        if (recovering) throw new SafeError("ADB recovery is in progress.");
        reply(200, { devices: await controller.devices() }); return;
      }
      if (req.method === "GET" && url.pathname === "/packages") { reply(200, { packages: await controller.packages(url.searchParams.get("serial")) }); return; }
      if (req.method === "GET" && url.pathname === "/action-target") {
        const snapshot = await controller.actionTarget({ serial: url.searchParams.get("serial"), packageName: url.searchParams.get("packageName") });
        controller.assertTransportGeneration(snapshot.generation);
        reply(200, snapshot); return;
      }
      if (req.method === "GET" && url.pathname === "/permissions") {
        reply(200, await controller.permissions({ serial: url.searchParams.get("serial"), packageName: url.searchParams.get("packageName") })); return;
      }
      if (req.method === "GET" && url.pathname === "/app-details") {
        reply(200, await controller.appDetails({ serial: url.searchParams.get("serial"), packageName: url.searchParams.get("packageName") })); return;
      }
      if (req.method === "GET" && url.pathname === "/apk/target") {
        const snapshot = await installer.target(url.searchParams.get("serial"));
        controller.assertTransportGeneration(snapshot.generation);
        reply(200, snapshot); return;
      }
      if (req.method === "GET" && url.pathname === "/apk/status") { reply(200, installer.status(url.searchParams.get("id"))); return; }
      if (req.method === "GET" && url.pathname === "/logcat/state") { reply(200, logcat.snapshot()); return; }
      if (req.method !== "POST" || !["/adb/restart-server", "/adb/reconnect-offline", "/adb/wifi/pair", "/adb/wifi/connect", "/actions", "/permissions/settings", "/permissions/change", "/deep-links/open", "/screenshot", "/screenshot/copy", "/apk/start", "/apk/chunk", "/apk/commit", "/apk/cancel", "/selection-changed", "/project-apps-changed", "/logcat/start", "/logcat/stop", "/logcat/clear"].includes(url.pathname)) { reply(404, { message: "Route not found." }); req.resume(); return; }
      const chunks: Buffer[] = [];
      let bytes = 0;
      const bodyLimit = url.pathname === "/apk/chunk" ? 64_000 : 8192;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > bodyLimit) { reply(413, { message: "Request is too large." }); req.resume(); return; }
        chunks.push(chunk);
      }
      let body: Record<string, unknown>;
      try {
        const raw = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes));
        const parsed: unknown = JSON.parse(raw || "{}");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
        body = parsed as Record<string, unknown>;
      } catch { throw new SafeError("Invalid JSON object."); }
      if (url.pathname === "/adb/restart-server" || url.pathname === "/adb/reconnect-offline") {
        if (Object.keys(body).length) throw new SafeError("Expected an empty object.");
        if (recovering) throw new SafeError("ADB recovery is in progress.");
        if (wifiBusy) throw new SafeError("An ADB Wi-Fi operation is in progress.");
        if (url.pathname === "/adb/restart-server") res.setTimeout(18_000);
        recovering = true;
        try { await controller.recoverAdb(url.pathname === "/adb/restart-server" ? "restart-server" : "reconnect-offline"); }
        finally { recovering = false; }
        reply(200, { ok: true }); return;
      }
      if (url.pathname === "/adb/wifi/pair" || url.pathname === "/adb/wifi/connect") {
        if (recovering) throw new SafeError("ADB recovery is in progress.");
        if (wifiBusy) throw new SafeError("An ADB Wi-Fi operation is in progress.");
        wifiBusy = true;
        try {
          reply(200, url.pathname === "/adb/wifi/pair"
            ? await controller.pairWifi(body.address, body.code)
            : await controller.connectWifi(body.address));
        } finally { wifiBusy = false; }
        return;
      }
      if (url.pathname === "/logcat/start") { reply(200, await logcat.start({ serial: body.serial, packageName: body.packageName })); return; }
      if (url.pathname === "/logcat/stop") { reply(200, await logcat.stop(captureIdentity(body))); return; }
      if (url.pathname === "/logcat/clear") { reply(200, logcat.clear(captureIdentity(body))); return; }
      if (url.pathname === "/apk/start") { reply(200, await installer.start(body)); return; }
      if (url.pathname === "/apk/chunk") { reply(200, await installer.chunk(body)); return; }
      if (url.pathname === "/apk/commit") { reply(200, installer.commit(body.id, body.replace)); return; }
      if (url.pathname === "/apk/cancel") { await installer.cancel(body.id); reply(200, { ok: true }); return; }
      if (url.pathname === "/screenshot") {
        const { file, serial } = await controller.readyDevice(body.serial);
        const { pngBase64 } = await captureScreenshot(options.executor, file, serial);
        const copyId = screenshotClipboard.remember(pngBase64);
        reply(200, { pngBase64, copyId }); return;
      }
      if (url.pathname === "/screenshot/copy") {
        if (Object.keys(body).length !== 1 || !Object.hasOwn(body, "copyId")) throw new SafeError("Expected only a screenshot copy ID.");
        await screenshotClipboard.copy(body.copyId); reply(200, { ok: true }); return;
      }
      if (url.pathname === "/permissions/settings") {
        await controller.openPermissionSettings({ serial: body.serial, packageName: body.packageName }, body.userId);
      } else if (url.pathname === "/permissions/change") {
        await controller.changePermission({ serial: body.serial, packageName: body.packageName }, body.userId, body.permission, body.change);
      } else if (url.pathname === "/deep-links/open") {
        await controller.openDeepLink({ serial: body.serial, packageName: body.packageName }, body.url);
      } else if (url.pathname === "/selection-changed" || url.pathname === "/project-apps-changed") {
        if (Object.keys(body).length) throw new SafeError("Expected an empty object.");
        await options.emit(url.pathname === "/selection-changed" ? SELECTION_CHANGED : PROJECT_APPS_CHANGED);
      } else if (url.pathname === "/actions") {
        await controller.action(body.action, { serial: body.serial, packageName: body.packageName }, body.snapshot);
        if (body.action === "uninstall") packagesChanged();
      } else {
        reply(404, { message: "Route not found." }); return;
      }
      reply(200, { ok: true });
    } catch (error) { reply(error instanceof CaptureConflict ? 409 : error instanceof SafeError ? 400 : 500, { message: error instanceof SafeError ? error.message : "Request failed." }); }
  });
  server.requestTimeout = 10_000; server.headersTimeout = 10_000; server.timeout = 15_000;
  return {
    server,
    listen: (port = 0) => new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve((server.address() as { port: number }).port); });
    }),
    close: async () => {
      screenshotClipboard.dispose();
      controller.shutdown(); server.closeAllConnections();
      await Promise.all([installer.shutdown(), logcat.shutdown(), new Promise<void>(resolve => server.close(() => resolve()))]);
    },
  };
}
