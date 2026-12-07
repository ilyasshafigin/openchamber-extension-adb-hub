import { describe, expect, test } from "bun:test";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { APK_CHUNK_BYTES, PACKAGES_CHANGED, TRANSPORT_BUSY, TRANSPORT_TARGET_CHANGED, TRANSPORT_UPDATE_REQUIRED, readTransportSnapshot } from "../shared/protocol";
import { createAdbHubServer } from "./server";

const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/JccAAAAASUVORK5CYII=";
const ready = "List of devices attached\nSERIAL device model:Pixel\n";

function controlledChild() {
  const proc = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: () => true,
  });
  let closed = false;
  return {
    process: proc as unknown as ChildProcessWithoutNullStreams,
    close(output: string | Buffer, code = 0) {
      if (closed) return;
      closed = true;
      proc.stdout.end(output); proc.stderr.end(); proc.emit("close", code);
    },
  };
}

function child(output: string | Buffer, code = 0) {
  const proc = controlledChild();
  queueMicrotask(() => proc.close(output, code));
  return proc.process;
}

describe("HTTP инструментов выбранного устройства", () => {
  test("изменение разрешения требует bearer и не подставляет другой Android user", async () => {
    const calls: string[][] = [];
    const hub = createAdbHubServer({
      token: "fake-token",
      executor: (_file, args) => {
        calls.push(args);
        if (args[0] === "devices") return child(ready);
        if (args[3] === "am") return child("10\n");
        if (args.slice(3, 5).join(" ") === "pm list") return child("package:org.example\n");
        if (args[3] === "dumpsys") return child([
          "Packages:", "  Package [org.example] (tag):", "    requested permissions:",
          "      android.permission.CAMERA", "    User 10: installed=true",
          "      runtime permissions:", "        android.permission.CAMERA: granted=false", "",
        ].join("\n"));
        if (args.slice(3, 5).join(" ") === "pm grant") return child("");
        return child("", 1);
      },
      emit: async () => {},
    });
    const port = await hub.listen();
    const change = (userId: number, authorized = true) => fetch(`http://127.0.0.1:${port}/permissions/change`, {
      method: "POST",
      headers: authorized ? { authorization: "Bearer fake-token" } : {},
      body: JSON.stringify({ serial: "SERIAL", packageName: "org.example", userId, permission: "android.permission.CAMERA", change: "grant" }),
    });
    try {
      expect((await change(10, false)).status).toBe(401);
      expect((await change(0)).status).toBe(400);
      expect(calls.some(args => args[3] === "dumpsys" || args[4] === "grant")).toBe(false);
      expect(await (await change(10)).json()).toEqual({ ok: true });
      expect(calls.at(-1)).toEqual(["-s", "SERIAL", "shell", "pm", "grant", "--user", "10", "org.example", "android.permission.CAMERA"]);
    } finally {
      await hub.close();
    }
  });

  test("снимок и загрузка привязаны к одному serial; лимит увеличен только для порций APK", async () => {
    const calls: string[][] = [];
    const events: string[] = [];
    const clipboardCalls: unknown[] = [];
    const copyId = "6425364f-a234-4f56-98b1-dcd33f1ff531";
    const install = controlledChild();
    let preflight: ReturnType<typeof controlledChild> | undefined;
    let holdPreflight = false;
    const hub = createAdbHubServer({
      token: "fake-token",
      executor: (_file, args) => {
        calls.push(args);
        if (args[0] === "devices") return child(ready.trimEnd() + " transport_id:42\n");
        if (args[2] === "exec-out") return child(Buffer.from(pngBase64, "base64"));
        if (args[2] === "install") return install.process;
        if (args.slice(3).join(" ") === "am get-current-user") {
          if (holdPreflight) { preflight = controlledChild(); return preflight.process; }
          return child("10\n");
        }
        if (args[0] === "kill-server" || args[0] === "start-server") return child("");
        return child("", 1);
      },
      emit: async topic => { events.push(topic); },
      screenshotClipboard: {
        remember: png => { clipboardCalls.push(png); return copyId; },
        copy: async id => { clipboardCalls.push(id); },
        dispose: () => {},
      },
    });
    const port = await hub.listen();
    const request = (path: string, body?: unknown, authorized = true) => fetch(`http://127.0.0.1:${port}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: authorized ? { authorization: "Bearer fake-token" } : {},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    try {
      expect((await request("/screenshot", { serial: "SERIAL" }, false)).status).toBe(401);
      expect((await request("/screenshot", { serial: "MISSING" })).status).toBe(400);
      expect(calls.filter(args => args[2] === "exec-out")).toEqual([]);
      expect(await (await request("/screenshot", { serial: "SERIAL" })).json()).toEqual({ pngBase64, copyId });
      expect(calls.at(-1)).toEqual(["-s", "SERIAL", "exec-out", "screencap", "-p"]);
      expect((await request("/screenshot/copy", { copyId }, false)).status).toBe(401);
      expect((await request("/screenshot/copy", { copyId, path: "untrusted.png" })).status).toBe(400);
      expect(clipboardCalls).toEqual([pngBase64]);
      expect(await (await request("/screenshot/copy", { copyId })).json()).toEqual({ ok: true });
      expect(clipboardCalls).toEqual([pngBase64, copyId]);

      const bytes = Buffer.alloc(APK_CHUNK_BYTES);
      bytes.set([0x50, 0x4b, 0x03, 0x04]);
      const base64 = bytes.toString("base64");
      expect((await request("/screenshot", { serial: "SERIAL", base64 })).status).toBe(413);
      const snapshot = readTransportSnapshot(await (await request("/apk/target?serial=SERIAL")).json());
      expect(snapshot).toMatchObject({ userId: 10, transportId: "42" });
      const start = await request("/apk/start", { serial: "SERIAL", snapshot, size: bytes.length });
      expect(start.status).toBe(200);
      const { id } = await start.json();
      expect(await (await request("/apk/chunk", { id, offset: 0, base64 })).json()).toEqual({ offset: bytes.length });
      expect(calls.some(args => args[2] === "install")).toBe(false);
      holdPreflight = true;
      expect((await request("/apk/commit", { id })).status).toBe(200);
      expect(await (await request("/adb/restart-server", {})).json()).toEqual({ message: TRANSPORT_BUSY });
      expect(calls.some(args => args[2] === "install")).toBe(false);
      preflight!.close("10\n");
      for (let i = 0; i < 50 && !calls.some(args => args[2] === "install"); i++) await Bun.sleep(5);
      expect(calls.some(args => args[2] === "install")).toBe(true);
      expect(await (await request("/adb/restart-server", {})).json()).toEqual({ message: TRANSPORT_BUSY });
      expect(calls.some(args => args[0] === "kill-server")).toBe(false);
      install.close("Performing Streamed Install\nSuccess\n");
      let state = "";
      for (let i = 0; i < 50; i++) {
        ({ state } = await (await request(`/apk/status?id=${encodeURIComponent(id)}`)).json());
        if (state !== "installing") break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(state).toBe("installed");
      const installs = calls.filter(args => args[2] === "install");
      expect(installs.map(args => args.slice(0, -1))).toEqual([["-t", "42", "install", "--no-incremental", "-R", "--user", "10"]]);
      expect(calls.filter(args => args.includes("get-current-user"))).toEqual(Array(3).fill(["-t", "42", "shell", "am", "get-current-user"]));
      expect(events).toEqual([PACKAGES_CHANGED]);
      expect((await request("/adb/restart-server", {})).status).toBe(200);
    } finally {
      preflight?.close("", 1);
      install.close("", 1);
      await hub.close();
    }
  });

  test("Restart не блокирует upload; старый commit и гонка start/GET не запускают установку", async () => {
    const calls: string[][] = [];
    const getTarget = "/apk/target?serial=SERIAL";
    const bytes = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
    let transportField = " transport_id:42";
    let holdUser = false;
    const pending: ReturnType<typeof controlledChild>[] = [];
    const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const hub = createAdbHubServer({
      token: "fake-token",
      executor: (_file, args) => {
        calls.push(args);
        if (args[0] === "devices") return child(ready.trimEnd() + transportField + "\n");
        if (args[0] === "kill-server" || args[0] === "start-server") return child("");
        if (args.includes("get-current-user")) {
          if (!holdUser) return child("10\n");
          const proc = controlledChild();
          entered[pending.length]?.resolve();
          pending.push(proc);
          return proc.process;
        }
        return child("", 1);
      },
      emit: async () => {},
    });
    const port = await hub.listen();
    const request = (path: string, body?: unknown) => fetch(`http://127.0.0.1:${port}${path}`, {
      method: body === undefined ? "GET" : "POST", headers: { authorization: "Bearer fake-token" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    try {
      const snapshot = await (await request(getTarget)).json();
      const start = (value: unknown) => request("/apk/start", { serial: "SERIAL", snapshot: value, size: bytes.length });
      const chunk = (id: string) => request("/apk/chunk", { id, offset: 0, base64: bytes.toString("base64") });
      const { id } = await (await start(snapshot)).json();
      expect((await request("/adb/restart-server", {})).status).toBe(200);
      expect(await (await chunk(id)).json()).toEqual({ offset: bytes.length });
      const rejected = await request("/apk/commit", { id });
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toEqual({ message: TRANSPORT_TARGET_CHANGED });
      expect((await request(`/apk/status?id=${id}`)).status).toBe(400);
      const fresh = await (await request(getTarget)).json();
      expect(fresh).toMatchObject({ userId: 10, transportId: "42" });
      expect(fresh.generation).not.toBe(snapshot.generation);

      holdUser = true;
      const getting = request(getTarget);
      await entered[0]!.promise;
      // Allow stale-commit file cleanup to release the upload slot.
      let starting: Promise<Response> | undefined;
      for (let i = 0; i < 50; i++) {
        const response = start(fresh);
        const result = await Promise.race([response, entered[1]!.promise]);
        if (!result) { starting = response; break; }
        expect(await result.json()).toEqual({ message: "An APK upload or install is already in progress." });
        await Bun.sleep(5);
      }
      expect(starting).toBeDefined();
      expect(pending).toHaveLength(2);
      expect((await request("/adb/restart-server", {})).status).toBe(200);
      for (const proc of pending) proc.close("10\n");
      expect(await (await getting).json()).toEqual({ message: TRANSPORT_TARGET_CHANGED });
      expect(await (await starting!).json()).toEqual({ message: TRANSPORT_TARGET_CHANGED });

      holdUser = false;
      for (const [field, message] of [[" transport_id:43", TRANSPORT_TARGET_CHANGED], ["", TRANSPORT_UPDATE_REQUIRED]] as const) {
        transportField = " transport_id:42";
        const newSnapshot = await (await request(getTarget)).json();
        let opened: Response | undefined;
        for (let i = 0; i < 50; i++) {
          opened = await start(newSnapshot);
          if (opened.ok) break;
          expect(await opened.json()).toEqual({ message: "An APK upload or install is already in progress." });
          await Bun.sleep(5);
        }
        expect(opened?.status).toBe(200);
        const { id } = await opened!.json();
        expect(await (await chunk(id)).json()).toEqual({ offset: bytes.length });
        transportField = field;
        expect((await request("/apk/commit", { id })).status).toBe(200);
        let status;
        for (let i = 0; i < 50; i++) {
          status = await (await request(`/apk/status?id=${id}`)).json();
          if (status.state !== "installing") break;
          await Bun.sleep(5);
        }
        expect(status).toEqual({ state: "failed", message });
      }
      expect(calls.some(args => args[2] === "install" || args[0] === "-s")).toBe(false);
    } finally {
      for (const proc of pending) proc.close("", 1);
      await hub.close();
    }
  });
});
