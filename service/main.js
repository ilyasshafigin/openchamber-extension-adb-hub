// node_modules/@openchamber/sdk/dist/scrollbar-style.js
var GUEST_SCROLLING_ATTRIBUTE = "data-oc-scrolling";
var GUEST_SCROLLBAR_CSS = `
:root {
  /* Quiet at rest like the app's own thumbs; hover gives a clear grab target. */
  --oc-scrollbar-thumb: color-mix(in srgb, var(--oc-muted, currentColor) 18%, transparent);
  --oc-scrollbar-thumb-hover: color-mix(in srgb, var(--oc-muted, currentColor) 36%, transparent);
  scrollbar-gutter: stable;
}
* {
  scrollbar-width: thin;
  scrollbar-color: transparent transparent;
}
:hover, [${GUEST_SCROLLING_ATTRIBUTE}] {
  scrollbar-color: var(--oc-scrollbar-thumb) transparent;
}
/* Chromium's standard scrollbar properties otherwise override its pseudo-elements. */
@supports selector(::-webkit-scrollbar) {
  *, :hover, [${GUEST_SCROLLING_ATTRIBUTE}] { scrollbar-width: auto; scrollbar-color: auto; }
  ::-webkit-scrollbar { width: 6px; height: 6px; background: transparent; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb {
    background: transparent;
    border-radius: 999px;
    min-width: 24px;
    min-height: 24px;
  }
  :hover::-webkit-scrollbar-thumb, [${GUEST_SCROLLING_ATTRIBUTE}]::-webkit-scrollbar-thumb { background: var(--oc-scrollbar-thumb); }
  ::-webkit-scrollbar-thumb:hover { background: var(--oc-scrollbar-thumb-hover); }
  ::-webkit-scrollbar-corner { background: transparent; }
  ::-webkit-scrollbar-button { display: none; width: 0; height: 0; }
}
@media (forced-colors: active) {
  *, :hover, [${GUEST_SCROLLING_ATTRIBUTE}] { scrollbar-color: auto; }
  ::-webkit-scrollbar-thumb, ::-webkit-scrollbar-thumb:hover { background: CanvasText; }
}
`;
function installGuestScrollbarActivity(doc) {
  const root = doc.documentElement;
  if (root.hasAttribute("data-oc-scrollbar-activity"))
    return;
  root.setAttribute("data-oc-scrollbar-activity", "");
  const timers = new WeakMap;
  doc.addEventListener("scroll", (event) => {
    const target = event.target === doc ? root : event.target;
    if (!(target instanceof Element))
      return;
    if (!target.hasAttribute("data-oc-scrolling"))
      target.setAttribute("data-oc-scrolling", "");
    const pending = timers.get(target);
    if (pending !== undefined)
      clearTimeout(pending);
    timers.set(target, setTimeout(() => {
      timers.delete(target);
      target.removeAttribute("data-oc-scrolling");
    }, 1000));
  }, { capture: true, passive: true });
}
var GUEST_SCROLLBAR_SCRIPT = `(${installGuestScrollbarActivity.toString()})(document);`;
// node_modules/@openchamber/sdk/dist/manifest.js
var GUEST_PROVIDER_LOGO_BYTES_MAX = 1024 * 1024;
var TRACKER_URL_TOKENS = ["{id}", "{segment}", "{segments+}"];
var TRACKER_URL_TOKEN_SET = new Set(TRACKER_URL_TOKENS);
// node_modules/@openchamber/sdk/dist/session-events.js
var GUEST_SESSION_EVENT_TYPES = [
  "turn-finished",
  "turn-failed",
  "permission-asked",
  "question-asked",
  "turn-started",
  "session-created",
  "session-archived",
  "session-deleted"
];
var SESSION_EVENTS_IDLE_MS = 10 * 60000;
var EVENT_TYPES = new Set(GUEST_SESSION_EVENT_TYPES);
// node_modules/@openchamber/sdk/dist/service-host.js
var SERVICE_HOST_PATH = "/service/call";
var OPENCHAMBER_HOST_CALLBACK_URL_ENV = "OPENCHAMBER_HOST_CALLBACK_URL";
var SERVICE_HOST_TIMEOUT_MS = 30000;
var SERVICE_SCHEDULE_IDLE_MS = 10 * 60000;
var MENTIONS_IDLE_MS = 10 * 60000;
class ServiceHostError extends Error {
  code;
  status;
  constructor(message, code, status) {
    super(message);
    this.name = "ServiceHostError";
    this.code = code;
    this.status = status;
  }
}
var createServiceHost = ({ env }) => {
  const call = async (method, input) => {
    const base = env[OPENCHAMBER_HOST_CALLBACK_URL_ENV];
    const token = env.OPENCHAMBER_SERVICE_TOKEN;
    if (!base || !token)
      throw new ServiceHostError("This service was not started by OpenChamber.", "HOST_UNAVAILABLE", 0);
    let response;
    try {
      response = await fetch(`${base.replace(/\/+$/, "")}${SERVICE_HOST_PATH}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ method, input }),
        signal: AbortSignal.timeout(SERVICE_HOST_TIMEOUT_MS)
      });
    } catch {
      throw new ServiceHostError("OpenChamber did not answer.", "HOST_UNAVAILABLE", 0);
    }
    const body = await response.json().catch(() => null);
    if (response.ok && body?.result !== undefined)
      return body.result;
    throw new ServiceHostError(body?.error?.message ?? `OpenChamber answered HTTP ${response.status}.`, body?.error?.code ?? "HOST_UNAVAILABLE", response.status);
  };
  return {
    sessions: {
      start: (input) => call("sessions.start", input),
      send: (sessionId, prompt) => call("sessions.send", { sessionId, prompt }),
      retry: (sessionId) => call("sessions.retry", { sessionId }),
      status: (sessionId) => call("sessions.status", { sessionId }),
      lastReply: (sessionId) => call("sessions.lastReply", { sessionId }),
      stop: (sessionId) => call("sessions.stop", { sessionId }),
      answerPermission: (sessionId, requestId, answer) => call("sessions.answerPermission", { sessionId, requestId, ...answer }),
      answerForm: (sessionId, formId, values, message) => call("sessions.answerForm", { sessionId, formId, values, ...message === undefined ? {} : { message } })
    },
    setInstructions: (directory, text) => call("instructions.set", { directory, text }),
    emit: (topic, data) => call("panels.emit", { topic, data }),
    readSettings: () => call("settings.read", {}).then(({ settings }) => settings),
    needsConfiguration: (message) => call("status.set", { needsConfiguration: message }),
    setMark: (target, mark) => call("marks.set", { target, mark })
  };
};
// node_modules/@openchamber/sdk/dist/file-editor.js
var patternExpressions = new Map;
// node_modules/@openchamber/sdk/dist/contract.js
var GUEST_FILE_STAT_KINDS = ["file", "directory", "other", "missing"];
var GUEST_GENERATE_LATE_KEEP_MS = 60 * 60000;
var HOST_REQUEST_ERROR_CODES = [
  "HOST_UNAVAILABLE",
  "HOST_TIMEOUT",
  "HOST_REJECTED",
  "DISCONNECTED",
  "DISABLED",
  "BAD_PATH",
  "NO_INTEGRATION",
  "NO_SERVICE",
  "SERVICE_FAILED",
  "REQUEST_FAILED",
  "RESPONSE_TOO_LARGE",
  "NO_SESSION",
  "SESSION_BUSY",
  "NOT_GRANTED",
  "NO_DIRECTORY",
  "NOT_FOUND",
  "FILE_TOO_LARGE",
  "DENIED",
  "NO_MODEL",
  "MODEL_FAILED",
  "UNSUPPORTED"
];
var SERVICE_STATUS_VALUES = ["stopped", "starting", "ready", "failed"];
var hostRequestErrorCodeSet = new Set(HOST_REQUEST_ERROR_CODES);
var serviceStatusSet = new Set(SERVICE_STATUS_VALUES);
var fileStatKindSet = new Set(GUEST_FILE_STAT_KINDS);
var HOST_PUSH_TYPES = new Set([
  "workspace",
  "shells",
  "ready",
  "directory",
  "session",
  "connection",
  "settings",
  "session-lifecycle",
  "item",
  "resolve",
  "action",
  "service-event",
  "status-control-event",
  "popover-closed",
  "file-open",
  "file-snapshot",
  "file-saved",
  "generate-late",
  "microphone-audio",
  "microphone-ended"
]);
// node_modules/@openchamber/sdk/dist/service-providers.js
var BROWSER_CONTROL_ACTIONS = [
  "browser.open",
  "browser.snapshot",
  "browser.click",
  "browser.type",
  "browser.select",
  "browser.scroll",
  "browser.back",
  "browser.forward",
  "browser.inspect",
  "browser.capture",
  "browser.resize",
  "browser.close"
];
var BROWSER_PROVIDER_IDLE_MS = 10 * 60000;
var CONTROL_ACTIONS = new Set(BROWSER_CONTROL_ACTIONS);
var SOURCE_CONTROL_PROVIDER_IDLE_MS = 10 * 60000;
var NOTIFICATIONS_PROVIDER_IDLE_MS = 10 * 60000;
var TRACKER_PROVIDER_IDLE_MS = 10 * 60000;
var QUOTA_PROVIDER_IDLE_MS = 10 * 60000;
// node_modules/@openchamber/sdk/dist/service-surface.js
var SURFACE_CONTROLLERS = ["none", "agent", "user"];
var CONTROLLERS = new Set(SURFACE_CONTROLLERS);
// service/executor.ts
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
var realExecutor = (file, args) => spawn(file, args, { shell: false, stdio: "pipe", windowsHide: true });

class SafeError extends Error {
}

class AdbUnavailable extends SafeError {
}

class AdbTimeout extends SafeError {
}

class MissingAdb extends Error {
}

class Commands {
  execute;
  timeoutMs;
  children = new Set;
  executable = "adb";
  constructor(execute, timeoutMs = 8000) {
    this.execute = execute;
    this.timeoutMs = timeoutMs;
  }
  async runFile(file, args, wifi, waitForClose = false) {
    let child;
    try {
      child = this.execute(file, args);
    } catch (error) {
      if (error.code === "ENOENT")
        throw new MissingAdb;
      throw new SafeError("Could not start adb.");
    }
    this.children.add(child);
    return new Promise((resolve, reject) => {
      let stdout = "", stderr = "", bytes = 0, settled = false, stdinFailed = false, closed = false;
      let pendingError;
      const finish = (error) => {
        if (settled)
          return;
        if (waitForClose && !closed) {
          pendingError ??= error;
          clearTimeout(timer);
          return;
        }
        settled = true;
        clearTimeout(timer);
        this.children.delete(child);
        if (error)
          reject(error);
        else
          resolve(stdout);
      };
      const stop = (error) => {
        if (waitForClose) {
          if (pendingError)
            return;
          finish(error);
          child.kill("SIGKILL");
        } else {
          child.kill("SIGKILL");
          finish(error);
        }
      };
      const timer = setTimeout(() => stop(wifi ? new AdbTimeout("The adb command timed out.") : new SafeError("The adb command timed out.")), this.timeoutMs);
      child.stdout.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > 1e6)
          stop(new SafeError("The adb response exceeds the size limit."));
        else
          stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk) => {
        stderr = (stderr + chunk.toString()).slice(-8192);
      });
      child.on("error", (error) => finish(error.code === "ENOENT" ? new MissingAdb : new SafeError("Could not start adb.")));
      child.once("close", (code) => {
        closed = true;
        if (pendingError) {
          finish(pendingError);
          return;
        }
        if (wifi && /(?:^|\n)\s*(?:adb:\s*)?(?:unknown|unrecognized) command\b/i.test(stdout + `
` + stderr)) {
          finish(new AdbUnavailable("This version of adb does not support the Wi-Fi command."));
        } else if (stdinFailed || code !== 0 || /(?:^|\n)\s*(?:error\b|exception\b|security\s*exception\b|failure\b|unable to |activity not started|no activity found)/i.test(stdout + `
` + stderr)) {
          finish(new SafeError("The adb command failed."));
        } else
          finish();
      });
      if (wifi?.code !== undefined) {
        if (child.stdin) {
          child.stdin.on("error", () => {
            stdinFailed = true;
          });
          try {
            child.stdin.end(`${wifi.code}
`);
          } catch {
            stdinFailed = true;
          }
        } else
          stdinFailed = true;
      }
    });
  }
  async run(args, file, waitForClose = false) {
    if (file === undefined)
      return (await this.runSelected(args, undefined, waitForClose)).output;
    try {
      return await this.runFile(file, args, undefined, waitForClose);
    } catch (error) {
      if (!(error instanceof MissingAdb))
        throw error;
      throw new SafeError("Could not find adb.");
    }
  }
  async runWifi(command, address, code) {
    return (await this.runSelected([command, address], { code })).output;
  }
  async runSelected(args, wifi, waitForClose = false) {
    const file = this.executable;
    try {
      return { file, output: await this.runFile(file, args, wifi, waitForClose) };
    } catch (error) {
      if (!(error instanceof MissingAdb))
        throw error;
      const roots = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, join(homedir(), "Library", "Android", "sdk")];
      for (const root of roots) {
        if (!root || !isAbsolute(root) || /[\x00-\x1f\x7f]/.test(root))
          continue;
        const candidate = join(root, "platform-tools", "adb");
        try {
          const output = await this.runFile(candidate, args, wifi, waitForClose);
          this.executable = candidate;
          return { file: candidate, output };
        } catch (next) {
          if (!(next instanceof MissingAdb))
            throw next;
        }
      }
      if (wifi)
        throw new AdbUnavailable("Could not find adb.");
      throw new SafeError("Could not find adb.");
    }
  }
  shutdown() {
    for (const child of this.children)
      child.kill("SIGKILL");
  }
}

// service/server.ts
import { createServer } from "node:http";

// shared/protocol.ts
function isTransportId(value) {
  return typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value) && (value.length < 19 || value <= "9223372036854775807");
}
function readTransportSnapshot(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 3 || !Object.hasOwn(value, "userId") || !Object.hasOwn(value, "transportId") || !Object.hasOwn(value, "generation"))
    return null;
  const { userId, transportId, generation } = value;
  if (typeof userId !== "number" || !Number.isSafeInteger(userId) || userId < 0 || !isTransportId(transportId) || typeof generation !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(generation))
    return null;
  return { userId, transportId, generation };
}
var TRANSPORT_UPDATE_REQUIRED = "Update Android SDK Platform Tools on the OpenChamber host: this ADB does not report transport IDs.";
var TRANSPORT_TARGET_CHANGED = "The ADB target has changed. Select it again and retry.";
var TRANSPORT_BUSY = "A protected ADB operation is already in progress.";
var ANDROID_USER_CHANGED = "The current Android user has changed.";
var SELECTION_CHANGED = "selection-changed";
var PACKAGES_CHANGED = "packages-changed";
var PROJECT_APPS_CHANGED = "project-apps-changed";
var APK_MAX_BYTES = 128 * 1024 * 1024;
var APK_CHUNK_BYTES = 45000;
var SCREENSHOT_MAX_BYTES = 5 * 1024 * 1024;

// service/apk.ts
import { randomUUID } from "node:crypto";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join as join2 } from "node:path";
var zipSignature = Buffer.from([80, 75, 3, 4]);
var maxInstallOutputBytes = 64 * 1024;
var cleanupRetryDelaysMs = [50, 200];
function isAlreadyInstalled(line) {
  const prefix = "adb: failed to install ";
  if (line.startsWith(prefix)) {
    const end = line.indexOf(": ", prefix.length);
    if (end === -1)
      return false;
    line = line.slice(end + 2);
  }
  return /^Failure \[INSTALL_FAILED_ALREADY_EXISTS(?:: [^\r\n]*)?\]$/.test(line);
}
function object(input) {
  if (input === null || typeof input !== "object" || Array.isArray(input))
    throw new SafeError("Invalid APK request.");
  return input;
}
function decodeChunk(value) {
  const invalid = () => new SafeError("Invalid APK chunk.");
  if (typeof value !== "string" || value.length === 0 || value.length > 4 * Math.ceil(APK_CHUNK_BYTES / 3))
    throw invalid();
  const data = Buffer.from(value, "base64");
  if (data.length > APK_CHUNK_BYTES || data.toString("base64") !== value)
    throw invalid();
  return data;
}

class ApkInstaller {
  options;
  active;
  terminal;
  closed = false;
  constructor(options) {
    this.options = options;
  }
  async target(serial) {
    if (this.closed)
      throw new SafeError("The APK installer is unavailable.");
    const { snapshot } = await this.options.transport.transportTarget(serial);
    this.options.transport.assertTransportGeneration(snapshot.generation);
    return snapshot;
  }
  async start(input) {
    const { serial, snapshot: rawSnapshot, size } = object(input);
    const snapshot = readTransportSnapshot(rawSnapshot);
    if (typeof serial !== "string" || !snapshot)
      throw new SafeError("Invalid APK installation target.");
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < zipSignature.length || size > APK_MAX_BYTES) {
      throw new SafeError("Invalid APK size.");
    }
    if (this.closed)
      throw new SafeError("The APK installer is unavailable.");
    this.options.transport.assertTransportGeneration(snapshot.generation);
    if (this.active)
      throw new SafeError("An APK upload or install is already in progress.");
    const job = { id: randomUUID(), serial, snapshot, size, offset: 0, signature: Buffer.alloc(zipSignature.length), phase: "preparing" };
    this.active = job;
    const setup = this.prepare(job);
    job.pending = setup;
    try {
      await setup;
      this.options.transport.assertTransportGeneration(snapshot.generation);
      job.pending = undefined;
      return { id: job.id };
    } catch (error) {
      await this.dispose(job);
      throw error instanceof SafeError ? error : new SafeError("Could not prepare the APK upload.");
    }
  }
  async prepare(job) {
    await this.options.transport.transportTarget(job.serial, job.snapshot);
    this.options.transport.assertTransportGeneration(job.snapshot.generation);
    if (this.closed)
      throw new SafeError("The APK installer is unavailable.");
    job.directory = await mkdtemp(join2(tmpdir(), "adb-hub-apk-"));
    job.path = join2(job.directory, `${job.id}.apk`);
    job.handle = await open(job.path, "wx", 384);
    if (this.closed)
      throw new SafeError("The APK installer is unavailable.");
    job.phase = "uploading";
    this.armExpiry(job);
  }
  armExpiry(job) {
    clearTimeout(job.timer);
    job.timer = setTimeout(() => {
      this.dispose(job).catch(() => {});
    }, this.options.uploadTtlMs ?? 10 * 60000);
    job.timer.unref();
  }
  async chunk(input) {
    const { id, offset, base64 } = object(input);
    const job = this.getStagedJob(id, "uploading");
    if (job.pending)
      throw new SafeError("An APK chunk is already being written.");
    if (offset !== job.offset)
      throw new SafeError("Invalid APK chunk offset.");
    const data = decodeChunk(base64);
    if (job.offset + data.length > job.size)
      throw new SafeError("The APK chunk exceeds the declared size.");
    const write = this.writeChunk(job, data);
    job.pending = write;
    try {
      await write;
    } catch {
      await this.dispose(job);
      throw new SafeError("Could not write the APK chunk.");
    }
    job.pending = undefined;
    if (job.phase !== "uploading")
      throw new SafeError("The APK upload is no longer available.");
    return { offset: job.offset };
  }
  async writeChunk(job, data) {
    if (!job.handle)
      throw new SafeError("The APK upload is no longer available.");
    let written = 0;
    while (written < data.length) {
      const { bytesWritten } = await job.handle.write(data, written, data.length - written, job.offset + written);
      if (!bytesWritten)
        throw new SafeError("Could not write the APK chunk.");
      written += bytesWritten;
    }
    if (job.offset < zipSignature.length)
      data.copy(job.signature, job.offset);
    job.offset += written;
  }
  commit(id, replace) {
    if (replace !== undefined && replace !== true)
      throw new SafeError("Invalid APK replacement confirmation.");
    const job = this.getStagedJob(id, replace ? "replacement-required" : "uploading");
    try {
      this.options.transport.assertTransportGeneration(job.snapshot.generation);
    } catch (error) {
      this.dispose(job).catch(() => {});
      throw error;
    }
    if (job.pending || job.offset !== job.size)
      throw new SafeError("The APK upload is incomplete.");
    if (!job.signature.equals(zipSignature))
      throw new SafeError("The upload does not have an APK ZIP signature.");
    const release = this.options.transport.reserveProtectedOperation(job.snapshot);
    job.phase = "installing";
    clearTimeout(job.timer);
    const install = this.install(job, replace === true).finally(release);
    job.pending = install;
    install.then((status) => {
      job.pending = undefined;
      if (status.state === "replacement-required" && !this.closed) {
        job.phase = "replacement-required";
        this.armExpiry(job);
        return;
      }
      if (!this.closed && status.state !== "replacement-required")
        this.remember(job.id, status);
      return this.dispose(job);
    }).catch(() => {});
    return { state: "installing" };
  }
  status(id) {
    if (typeof id === "string" && this.active?.id === id) {
      const { phase } = this.active;
      if (phase === "uploading" || phase === "installing" || phase === "replacement-required")
        return { state: phase };
    }
    if (this.terminal && this.terminal.id === id)
      return { ...this.terminal.status };
    throw new SafeError("The APK job is no longer available.");
  }
  async cancel(id) {
    await this.dispose(this.getStagedJob(id, "uploading", "replacement-required"));
  }
  async shutdown() {
    this.closed = true;
    clearTimeout(this.terminal?.timer);
    this.terminal = undefined;
    const job = this.active;
    if (!job)
      return;
    job.stopInstall?.();
    job.cleanupRetry?.ref();
    await this.dispose(job);
  }
  getStagedJob(id, ...phases) {
    const job = this.active;
    if (typeof id !== "string" || !job || job.id !== id || !phases.includes(job.phase)) {
      throw new SafeError("The APK upload is no longer available.");
    }
    return job;
  }
  dispose(job) {
    if (job.cleanup)
      return job.cleanup;
    job.phase = "disposing";
    clearTimeout(job.timer);
    job.cleanup = (async () => {
      await job.pending?.catch(() => {});
      await this.cleanTemporaryFiles(job);
      if (this.active === job)
        this.active = undefined;
    })().catch((error) => {
      job.cleanup = undefined;
      throw error;
    });
    return job.cleanup;
  }
  async cleanTemporaryFiles(job) {
    for (let attempt = 0;; attempt++) {
      try {
        try {
          await job.handle?.close();
          job.handle = undefined;
        } finally {
          if (job.directory) {
            if (this.options.removeTemporaryDirectory)
              await this.options.removeTemporaryDirectory(job.directory);
            else
              await rm(job.directory, { recursive: true, force: true });
            job.directory = undefined;
          }
        }
        return;
      } catch {
        const delay = cleanupRetryDelaysMs[attempt];
        if (delay === undefined)
          throw new SafeError("Could not clean up the temporary APK.");
        await new Promise((resolve) => {
          job.cleanupRetry = setTimeout(resolve, delay);
          if (!this.closed)
            job.cleanupRetry.unref();
        });
        job.cleanupRetry = undefined;
      }
    }
  }
  remember(id, status) {
    clearTimeout(this.terminal?.timer);
    const timer = setTimeout(() => {
      if (this.terminal?.id === id)
        this.terminal = undefined;
    }, this.options.terminalTtlMs ?? 60000);
    timer.unref();
    this.terminal = { id, status, timer };
    if (status.state === "installed")
      Promise.resolve().then(this.options.onInstalled).catch(() => {});
  }
  async install(job, replace) {
    if (!job.path)
      return { state: "failed", message: "The APK upload is no longer available." };
    let file;
    let simulator;
    try {
      ({ file, simulator } = await this.options.transport.transportTarget(job.serial, job.snapshot, true));
    } catch (error) {
      const message = error instanceof SafeError && [TRANSPORT_TARGET_CHANGED, TRANSPORT_UPDATE_REQUIRED, ANDROID_USER_CHANGED].includes(error.message) ? error.message : "Could not verify the selected device and Android user for installation.";
      return { state: "failed", message };
    }
    if (this.closed)
      return { state: "failed", message: "The APK installer is unavailable." };
    let child;
    const allowReplacement = replace || simulator;
    try {
      child = this.options.executor(file, ["-t", job.snapshot.transportId, "install", "--no-incremental", allowReplacement ? "-r" : "-R", "--user", String(job.snapshot.userId), job.path]);
    } catch {
      return { state: "failed", message: "Could not start adb." };
    }
    return new Promise((resolve) => {
      let stdout = "", stderr = "", bytes = 0, stopped, outcomeUnknown = false;
      const stop = (message, unknown = false) => {
        if (stopped)
          return;
        stopped = message;
        outcomeUnknown = unknown;
        child.kill("SIGKILL");
      };
      job.stopInstall = () => stop("The APK installer is unavailable.");
      const timer = setTimeout(() => stop("adb install timed out; check the device for the result.", true), this.options.installTimeoutMs ?? 120000);
      const count = (chunk) => {
        bytes += chunk.length;
        if (bytes > maxInstallOutputBytes)
          stop("The adb install response exceeds the size limit.", true);
      };
      child.stdout.on("data", (chunk) => {
        count(chunk);
        if (!stopped)
          stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk) => {
        count(chunk);
        if (!stopped)
          stderr += chunk.toString();
      });
      child.on("error", () => {
        stopped ??= "Could not start adb.";
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        job.stopInstall = undefined;
        const output = stdout.split(/\r?\n/);
        const success = output.includes("Success");
        if (outcomeUnknown)
          resolve({ state: "outcome-unknown" });
        else if (!stopped && code === 0 && success)
          resolve({ state: "installed" });
        else if (!stopped && !allowReplacement && code !== null && code !== 0 && !success && (output.some(isAlreadyInstalled) || stderr.split(/\r?\n/).some(isAlreadyInstalled)))
          resolve({ state: "replacement-required" });
        else
          resolve({ state: "failed", message: stopped ?? (allowReplacement ? "adb could not install the APK." : "adb could not install the APK without replacing an existing app.") });
      });
    });
  }
}

// service/controller.ts
import { randomUUID as randomUUID2 } from "node:crypto";
import { isIP } from "node:net";

// service/app-details.ts
var invalid = () => new SafeError("Could not read details for the selected package.");
function isUnsupportedComponentsOption(output) {
  return /^\s*(?:Unknown argument|Unknown option|Unsupported option):?\s+['"]?--all-components['"]?(?:; use -h for help)?\s*$/im.test(output);
}
function parseAppDetails(output, pkg, withComponents) {
  if (output.length > 1e6)
    throw invalid();
  const raw = output.split(/\r?\n/);
  if (raw.length > 32768)
    throw invalid();
  const lines = raw.filter((line) => line.trim()).map((line) => {
    const indent = /^[ \t]*/.exec(line)[0].length;
    return { indent, text: line.slice(indent).trimEnd() };
  });
  const sections = lines.flatMap((line, i) => line.indent === 0 && line.text === "Packages:" ? [i] : []);
  if (sections.length !== 1)
    throw invalid();
  const start = sections[0];
  let end = start + 1;
  while (end < lines.length && lines[end].indent > 0)
    end++;
  const matches = [];
  for (let i = start + 1;i < end; i++) {
    const line = lines[i];
    if (line.indent === 2 && /^Package \[([^\]]+)\] \([^\s()]+\):$/.exec(line.text)?.[1] === pkg)
      matches.push(i);
  }
  if (matches.length !== 1)
    throw invalid();
  const block = matches[0];
  let blockEnd = block + 1;
  while (blockEnd < end && lines[blockEnd].indent > 2)
    blockEnd++;
  let versionName = null, versionCode = null;
  let minSdk = null, targetSdk = null;
  let versionSeen = false, nameSeen = false, userSeen = false;
  const components = { activities: [], services: [], receivers: [], providers: [] };
  const seen = new Set;
  for (let i = block + 1;i < blockEnd; i++) {
    const line = lines[i];
    if (line.indent !== 4)
      continue;
    if (line.text.startsWith("versionCode=")) {
      if (versionSeen)
        throw invalid();
      versionSeen = true;
      const m = /^versionCode=(\d+)(?:\s+minSdk=(\d+))?\s+targetSdk=(\d+)$/.exec(line.text);
      if (m && m[1].length <= 20) {
        versionCode = m[1];
        const min = m[2] === undefined ? null : Number(m[2]), target = Number(m[3]);
        minSdk = min !== null && Number.isSafeInteger(min) ? min : null;
        targetSdk = Number.isSafeInteger(target) ? target : null;
      }
    } else if (line.text.startsWith("versionName=")) {
      if (nameSeen)
        throw invalid();
      nameSeen = true;
      const value = line.text.slice("versionName=".length);
      if (value && value !== "null" && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value))
        versionName = value;
    } else if (/^User \d+:/.test(line.text)) {
      userSeen = true;
    } else {
      const group = /^(activities|services|receivers|providers):$/.exec(line.text)?.[1];
      if (!group)
        continue;
      if (seen.has(group) || userSeen)
        throw invalid();
      seen.add(group);
      const names = new Set;
      while (i + 1 < blockEnd && lines[i + 1].indent > 4) {
        const row = lines[++i];
        const match = /^([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+)\/(\.?[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*)$/.exec(row.text);
        if (row.indent !== 6 || !match || match[1] !== pkg || row.text.length > 512)
          throw invalid();
        names.add(row.text);
        if (names.size > 1024)
          throw invalid();
      }
      if (!names.size)
        throw invalid();
      components[group] = [...names];
    }
  }
  return { versionName, versionCode, minSdk, targetSdk, components: withComponents && versionSeen && nameSeen && userSeen && versionCode !== null && targetSdk !== null ? components : null };
}

// service/permissions-parser.ts
function isPermissionName(value) {
  return typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_.]{0,254}$/.test(value);
}
var mutableFlags = new Set([
  "USER_SET",
  "USER_FIXED",
  "USER_SENSITIVE_WHEN_GRANTED",
  "USER_SENSITIVE_WHEN_DENIED",
  "REVOKE_WHEN_REQUESTED",
  "ONE_TIME"
]);
var invalidDump = () => new SafeError("Could not read permissions for the selected package.");
function* children(lines, parent, end) {
  const level = lines[parent]?.indent ?? -1;
  let childLevel = Infinity;
  for (let i = parent + 1;i < end; i++)
    childLevel = Math.min(childLevel, lines[i].indent);
  if (childLevel <= level)
    throw invalidDump();
  for (let i = parent + 1;i < end; ) {
    let next = i + 1;
    while (next < end && lines[next].indent > childLevel)
      next++;
    yield [lines[i], i, next];
    i = next;
  }
}
function readGrants(lines, start, end, userId, runtime, explicit, unscoped, changes) {
  for (const [line, rowStart, rowEnd] of children(lines, start, end)) {
    if (line.text.length > 2048)
      throw invalidDump();
    const colon = line.text.indexOf(":");
    const name = colon === -1 ? line.text : line.text.slice(0, colon).trimEnd();
    const repeated = changes?.has(name);
    if (changes && isPermissionName(name))
      changes.set(name, undefined);
    const row = /^([^:]+):\s*granted=([^,\s]*)(.*)$/.exec(line.text);
    if (!row || !isPermissionName(row[1]))
      continue;
    const [, , value, attributes] = row;
    const [prefix, ...fields] = attributes.split(",").map((field) => field.trim());
    const ids = fields.flatMap((field) => /^userId=(\d+)$/.exec(field)?.[1] ?? []);
    const syntaxKnown = prefix === "" && fields.length <= 2 && fields.every((field) => /^flags=\[[A-Z0-9_| ]*\]$|^userId=\d+$/.test(field));
    const grants = ids.length === 0 ? runtime ? explicit : unscoped : explicit;
    if (!grants || ids.length > 0 && !ids.some((id) => Number(id) === userId))
      continue;
    const status = !syntaxKnown || ids.length > 1 ? "unknown" : value === "true" ? "granted" : value === "false" ? "not-granted" : "unknown";
    const previous = grants.get(name);
    grants.set(name, previous === undefined || previous === status ? status : "unknown");
    if (!changes || repeated || rowEnd !== rowStart + 1 || status === "unknown")
      continue;
    if (attributes !== "") {
      const flags = fields.filter((field) => field.startsWith("flags="));
      if (flags.length !== 1)
        continue;
      const contents = flags[0].slice("flags=[".length, -1).trim();
      if (contents && !contents.split("|").every((flag) => mutableFlags.has(flag.trim())))
        continue;
    }
    changes.set(name, status === "granted" ? "revoke" : "grant");
  }
}
function parsePermissions(output, packageName, userId) {
  if (output.length > 1e6)
    throw invalidDump();
  const rawLines = output.split(/\r?\n/);
  if (rawLines.length > 32768)
    throw invalidDump();
  const lines = [];
  for (const raw of rawLines) {
    if (!raw.trim())
      continue;
    const leading = /^[ \t]*/.exec(raw)[0];
    lines.push({ indent: leading.length, text: raw.slice(leading.length).trimEnd() });
  }
  const sections = [...children(lines, -1, lines.length)].filter(([line]) => line.indent === 0 && line.text === "Packages:");
  if (sections.length !== 1)
    throw invalidDump();
  const [, sectionStart, sectionEnd] = sections[0];
  const packages = [...children(lines, sectionStart, sectionEnd)].filter(([line]) => /^Package \[([^\]]+)\] \([^\s()]+\):$/.exec(line.text)?.[1] === packageName);
  if (packages.length !== 1)
    throw invalidDump();
  const [, packageStart, packageEnd] = packages[0];
  const requested = new Set;
  const runtime = new Map;
  const runtimeChanges = new Map;
  const install = new Map;
  const ownerInstall = userId === 0 ? new Map : undefined;
  const seen = new Set;
  const unique = (section) => {
    if (seen.has(section))
      throw invalidDump();
    seen.add(section);
  };
  for (const [line, start, end] of children(lines, packageStart, packageEnd)) {
    if (line.text === "requested permissions:") {
      unique("requested");
      for (const [row, rowStart, rowEnd] of children(lines, start, end)) {
        if (rowEnd !== rowStart + 1 || !isPermissionName(row.text))
          throw invalidDump();
        requested.add(row.text);
        if (requested.size > 1024)
          throw invalidDump();
      }
    } else if (line.text === "install permissions:") {
      unique("install");
      readGrants(lines, start, end, userId, false, install, ownerInstall);
    } else {
      const user = /^User (\d+):(?:\s|$)/.exec(line.text);
      if (!user || Number(user[1]) !== userId)
        continue;
      unique("user");
      for (const [section, sectionStart2, sectionEnd2] of children(lines, start, end)) {
        if (section.text !== "runtime permissions:")
          continue;
        unique("runtime");
        readGrants(lines, sectionStart2, sectionEnd2, userId, true, runtime, undefined, runtimeChanges);
      }
    }
  }
  return [...requested].map((name) => {
    const status = runtime.get(name) ?? install.get(name) ?? ownerInstall?.get(name) ?? "unknown";
    const change = runtimeChanges.get(name);
    return change ? { name, status, change } : { name, status };
  });
}

// service/controller.ts
function serial(value) {
  if (typeof value !== "string" || !/^(?:[A-Za-z0-9_][A-Za-z0-9_.:[\]-]{0,255}|\[[0-9A-Fa-f:.]+\]:[0-9]{1,5})$/.test(value))
    throw new SafeError("Invalid device serial.");
  return value;
}
function packageName(value) {
  if (typeof value !== "string" || value.length > 255 || !/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+$/.test(value))
    throw new SafeError("Invalid package name.");
  return value;
}
var blockedDeepLinkSchemes = new Set([
  "about",
  "android-app",
  "blob",
  "brave",
  "browser",
  "chrome",
  "chrome-extension",
  "chrome-search",
  "chrome-untrusted",
  "content",
  "data",
  "devtools",
  "edge",
  "edge-extension",
  "file",
  "filesystem",
  "intent",
  "javascript",
  "moz-extension",
  "opera",
  "resource",
  "safari-extension",
  "safari-web-extension",
  "view-source",
  "vivaldi"
]);
function deepLinkUrl(value) {
  const invalid2 = () => new SafeError("Enter a valid HTTP(S) or Android app link.");
  if (typeof value !== "string" || value.length > 4096 || /[\s\p{Cc}\p{Cf}\p{Cs}"<>\\`{}|^]|%(?![\da-f]{2})/iu.test(value))
    throw invalid2();
  const match = /^([a-z][a-z\d+.-]*):(.+)$/i.exec(value);
  if (!match)
    throw invalid2();
  const scheme = match[1].toLowerCase();
  if (blockedDeepLinkSchemes.has(scheme))
    throw invalid2();
  const web = scheme === "http" || scheme === "https";
  if (web && !/^\/\/[^/?#]/.test(match[2]))
    throw invalid2();
  try {
    const parsed = new URL(value);
    if (web && !parsed.hostname)
      throw invalid2();
  } catch {
    throw invalid2();
  }
  return value;
}
function wifiEndpoint(value) {
  if (value.length > 53)
    return;
  const match = /^(\d{1,3}(?:\.\d{1,3}){3}|\[[0-9A-Fa-f:.]+\]):(\d{1,5})$/.exec(value);
  if (!match)
    return;
  const host = match[1], port = Number(match[2]);
  if (port < 1 || port > 65535)
    return;
  if (host.startsWith("[")) {
    if (isIP(host.slice(1, -1)) !== 6)
      return;
    return `${new URL(`http://${host}`).hostname}:${port}`;
  }
  if (isIP(host) === 4)
    return `${host}:${port}`;
}

class Controller {
  commands;
  generation = randomUUID2();
  protectedOperations = 0;
  restarting = false;
  constructor(executor) {
    this.commands = new Commands(executor);
  }
  shutdown() {
    this.commands.shutdown();
  }
  parseDevices(output) {
    return output.split(/\r?\n/).slice(1).flatMap((line) => {
      const match = line.trim().match(/^(\S+)\s+(device|offline|unauthorized|no permissions)(?:\s+(.*))?$/);
      if (!match)
        return [];
      try {
        serial(match[1]);
      } catch {
        return [];
      }
      const model = match[3]?.match(/(?:^|\s)model:(\S+)/)?.[1]?.replace(/_/g, " ");
      const fields = match[3]?.split(/\s+/) ?? [];
      const simulator = fields.includes("device:simulator") && fields.some((field) => /^product:simulator_.+/.test(field));
      const device = { serial: match[1], label: simulator ? `Android Simulator (${match[1]})` : model || match[1], state: match[2], ...simulator ? { simulator: true } : {} };
      const transportId = fields.at(-1)?.match(/^transport_id:(.*)$/)?.[1];
      return [{ device, simulator, transportId, reportsTransport: fields.some((field) => field.startsWith("transport_id:")) }];
    });
  }
  async devices() {
    return this.parseDevices(await this.commands.run(["devices", "-l"])).map((row) => row.device);
  }
  async wifiCommand(command, value, code) {
    const address = typeof value === "string" ? wifiEndpoint(value) : undefined;
    if (typeof value !== "string" || !address) {
      throw new SafeError("Enter an IPv4 or bracketed IPv6 address with an explicit port (1–65535).");
    }
    const failed = () => new SafeError(command === "pair" ? "Could not pair. Check the pairing address and code, and make sure both devices are on the same network." : "Could not connect. Check the connection address and make sure Wireless debugging is enabled and both devices are on the same network.");
    let output;
    try {
      output = await this.commands.runWifi(command, value, code);
    } catch (error) {
      if (error instanceof AdbUnavailable)
        throw new SafeError("Install or update Android SDK Platform Tools on the OpenChamber host.");
      if (error instanceof AdbTimeout)
        throw new SafeError("The ADB Wi-Fi command timed out. Check the address and network, then try again.");
      throw failed();
    }
    const result = output.split(/\r?\n/).filter((line) => line.length > 0).at(-1) ?? "";
    const match = command === "pair" ? /^(?:Enter pairing code: )?Successfully paired to (\S+) \[guid=([A-Za-z0-9][A-Za-z0-9_.-]{0,254})\]$/.exec(result) : /^(?:already )?connected to (\S+)$/.exec(result);
    if (!match || wifiEndpoint(match[1]) !== address)
      throw failed();
    return { serial: match[1], guid: match[2], failed };
  }
  async pairWifi(address, code) {
    if (typeof code !== "string" || !/^\d{6}$/.test(code))
      throw new SafeError("Enter the six-digit pairing code shown on Android.");
    const { guid, failed } = await this.wifiCommand("pair", address, code);
    if (!guid || guid === code)
      throw failed();
    return { guid };
  }
  async connectWifi(address) {
    const { serial: serial2 } = await this.wifiCommand("connect", address);
    return { serial: serial2 };
  }
  async recoverAdb(action) {
    if (action === "reconnect-offline") {
      try {
        await this.commands.run(["reconnect", "offline"]);
      } catch {
        throw new SafeError("Could not reconnect offline devices.");
      }
      return;
    }
    if (this.protectedOperations > 0)
      throw new SafeError(TRANSPORT_BUSY);
    if (this.restarting)
      throw new SafeError("ADB recovery is in progress.");
    this.restarting = true;
    this.generation = randomUUID2();
    try {
      let file;
      try {
        ({ file } = await this.commands.runSelected(["kill-server"], undefined, true));
      } catch {
        throw new SafeError("Could not stop the ADB server.");
      }
      try {
        await this.commands.run(["start-server"], file, true);
      } catch {
        throw new SafeError("ADB server stopped, but could not be started.");
      }
    } finally {
      this.restarting = false;
    }
  }
  assertTransportGeneration(generation) {
    if (generation !== this.generation)
      throw new SafeError(TRANSPORT_TARGET_CHANGED);
    if (this.restarting)
      throw new SafeError("ADB recovery is in progress.");
  }
  reserveProtectedOperation(snapshot) {
    this.assertTransportGeneration(snapshot.generation);
    this.protectedOperations++;
    return () => {
      this.protectedOperations--;
    };
  }
  async ready(deviceSerial) {
    const { file, output } = await this.commands.runSelected(["devices", "-l"]);
    if (!this.parseDevices(output).some(({ device }) => device.serial === deviceSerial && device.state === "device"))
      throw new SafeError("Device is not ready.");
    return file;
  }
  async readyDevice(value) {
    const deviceSerial = serial(value);
    return { file: await this.ready(deviceSerial), serial: deviceSerial };
  }
  async installed(deviceSerial, file) {
    const output = await this.commands.run(["-s", deviceSerial, "shell", "pm", "list", "packages", "-3"], file);
    return output.split(/\r?\n/).flatMap((line) => {
      if (!line.startsWith("package:"))
        return [];
      try {
        return [packageName(line.slice(8).trim())];
      } catch {
        return [];
      }
    }).sort();
  }
  async packages(value) {
    const deviceSerial = serial(value);
    await this.ready(deviceSerial);
    return this.installed(deviceSerial);
  }
  async captureExecutable(target) {
    const file = await this.ready(target.serial);
    await this.requireInstalled(target.serial, target.packageName, file);
    return file;
  }
  async captureSource(target) {
    const { file, output } = await this.commands.runSelected(["devices", "-l"]);
    const rows = this.parseDevices(output);
    const matches = rows.filter((row2) => row2.device.serial === target.serial);
    const row = matches[0];
    if (!row || row.device.state !== "device")
      throw new SafeError("Device is not ready.");
    if (!row.simulator) {
      await this.requireInstalled(target.serial, target.packageName, file);
      return { file };
    }
    const id = row.transportId;
    if (matches.length !== 1 || !isTransportId(id) || rows.some((other) => other !== row && other.transportId === id)) {
      throw new SafeError(TRANSPORT_TARGET_CHANGED);
    }
    await this.requireCapturePackage(file, id, target.packageName);
    return { file, transportId: id };
  }
  async verifySimulatorCapture(target, file, transportId) {
    const rows = this.parseDevices(await this.commands.run(["devices", "-l"], file));
    const matches = rows.filter((row2) => row2.device.serial === target.serial);
    const row = matches[0];
    if (matches.length !== 1 || !row?.simulator || row.device.state !== "device" || row.transportId !== transportId || rows.some((other) => other !== row && other.transportId === transportId))
      throw new SafeError(TRANSPORT_TARGET_CHANGED);
    await this.requireCapturePackage(file, transportId, target.packageName);
  }
  async requireCapturePackage(file, transportId, pkg) {
    const output = await this.commands.run(["-t", transportId, "shell", "pm", "list", "packages", "-3"], file);
    if (!output.split(/\r?\n/).includes(`package:${pkg}`))
      throw new SafeError("Package is not installed on the selected device.");
  }
  async requireInstalled(deviceSerial, pkg, file) {
    if (!(await this.installed(deviceSerial, file)).includes(pkg))
      throw new SafeError("Package is not installed on the selected device.");
  }
  async deviceUser(value, expectedUserId) {
    const { file, serial: deviceSerial } = await this.readyDevice(value);
    const userId = await this.currentUser(["-s", deviceSerial], file, expectedUserId);
    return { file, serial: deviceSerial, userId };
  }
  async currentUser(selector, file, expectedUserId, waitForClose = false) {
    const currentUser = (await this.commands.run([...selector, "shell", "am", "get-current-user"], file, waitForClose)).trim();
    const userId = Number(currentUser);
    if (!/^\d+$/.test(currentUser) || !Number.isSafeInteger(userId))
      throw new SafeError("Could not determine the current Android user.");
    if (expectedUserId !== undefined && userId !== expectedUserId)
      throw new SafeError(ANDROID_USER_CHANGED);
    return userId;
  }
  async verifiedActionTarget(deviceSerial, pkg, expectedUserId) {
    const { file, userId } = await this.deviceUser(deviceSerial, expectedUserId);
    const installed = await this.commands.run(["-s", deviceSerial, "shell", "pm", "list", "packages", "-3", "--user", String(userId)], file);
    if (!installed.split(/\r?\n/).includes(`package:${pkg}`))
      throw new SafeError("Package is not installed for the selected Android user.");
    return { file, userId };
  }
  async transportTarget(value, expected, waitForClose = false) {
    const deviceSerial = serial(value), generation = expected?.generation ?? this.generation;
    this.assertTransportGeneration(generation);
    const { file, output } = await this.commands.runSelected(["devices", "-l"], undefined, waitForClose);
    this.assertTransportGeneration(generation);
    const rows = this.parseDevices(output);
    const matching = rows.filter(({ device }) => device.serial === deviceSerial);
    const row = matching[0];
    if (matching.length !== 1 || row?.device.state !== "device") {
      throw new SafeError(expected || matching.length > 1 ? TRANSPORT_TARGET_CHANGED : "Device is not ready.");
    }
    if (!rows.some((row2) => row2.reportsTransport))
      throw new SafeError(TRANSPORT_UPDATE_REQUIRED);
    const { transportId } = row;
    if (!isTransportId(transportId) || expected && expected.transportId !== transportId || rows.some((other) => other !== row && other.transportId === transportId))
      throw new SafeError(TRANSPORT_TARGET_CHANGED);
    const userId = await this.currentUser(["-t", transportId], file, expected?.userId, waitForClose);
    this.assertTransportGeneration(generation);
    return { file, snapshot: { userId, transportId, generation }, simulator: row.simulator };
  }
  async protectedActionTarget(deviceSerial, pkg, expected) {
    const { file, snapshot } = await this.transportTarget(deviceSerial, expected, !!expected);
    this.assertTransportGeneration(snapshot.generation);
    const selector = ["-t", snapshot.transportId, "shell", "pm"];
    const installed = await this.commands.run([...selector, "list", "packages", "-3", "--user", String(snapshot.userId)], file, !!expected);
    this.assertTransportGeneration(snapshot.generation);
    if (!installed.split(/\r?\n/).includes(`package:${pkg}`))
      throw new SafeError("Package is not installed for the selected Android user.");
    return { file, snapshot, selector };
  }
  async actionTarget(target) {
    return (await this.protectedActionTarget(serial(target.serial), packageName(target.packageName))).snapshot;
  }
  async appDetails(target) {
    const deviceSerial = serial(target.serial), pkg = packageName(target.packageName);
    const file = await this.captureExecutable({ serial: deviceSerial, packageName: pkg });
    const prefix = ["-s", deviceSerial, "shell", "dumpsys", "package"];
    const output = await this.commands.run([...prefix, "--all-components", pkg], file);
    if (isUnsupportedComponentsOption(output)) {
      return parseAppDetails(await this.commands.run([...prefix, pkg], file), pkg, false);
    }
    return parseAppDetails(output, pkg, true);
  }
  async permissions(target) {
    const deviceSerial = serial(target.serial), pkg = packageName(target.packageName);
    const { file, userId } = await this.verifiedActionTarget(deviceSerial, pkg);
    const output = await this.commands.run(["-s", deviceSerial, "shell", "dumpsys", "package", pkg], file);
    return { userId, permissions: parsePermissions(output, pkg, userId) };
  }
  async changePermission(target, expectedUserId, permission, change) {
    const deviceSerial = serial(target.serial), pkg = packageName(target.packageName);
    if (typeof expectedUserId !== "number" || !Number.isSafeInteger(expectedUserId) || expectedUserId < 0)
      throw new SafeError("Invalid Android user ID.");
    if (!isPermissionName(permission))
      throw new SafeError("Invalid permission name.");
    if (change !== "grant" && change !== "revoke")
      throw new SafeError("Invalid permission change.");
    const { file, userId } = await this.verifiedActionTarget(deviceSerial, pkg, expectedUserId);
    const prefix = ["-s", deviceSerial, "shell"];
    const output = await this.commands.run([...prefix, "dumpsys", "package", pkg], file);
    const entry = parsePermissions(output, pkg, userId).find((row) => row.name === permission);
    if (entry?.change !== change)
      throw new SafeError("This permission change is no longer available.");
    const failed = () => new SafeError("Could not change the permission for the selected package.");
    let result;
    try {
      result = await this.commands.run([...prefix, "pm", change, "--user", String(userId), pkg, permission], file);
    } catch {
      throw failed();
    }
    if (result.trim() !== "")
      throw failed();
  }
  async openPermissionSettings(target, expectedUserId) {
    const deviceSerial = serial(target.serial), pkg = packageName(target.packageName);
    if (typeof expectedUserId !== "number" || !Number.isSafeInteger(expectedUserId) || expectedUserId < 0)
      throw new SafeError("Invalid Android user ID.");
    const { file, userId } = await this.verifiedActionTarget(deviceSerial, pkg, expectedUserId);
    const failed = () => new SafeError("Could not open Android settings for the selected package.");
    let output;
    try {
      output = await this.commands.run([
        "-s",
        deviceSerial,
        "shell",
        "am",
        "start",
        "--user",
        String(userId),
        "-a",
        "android.settings.APPLICATION_DETAILS_SETTINGS",
        "-d",
        `package:${pkg}`,
        "-p",
        "com.android.settings"
      ], file);
    } catch {
      throw failed();
    }
    if (/^\s*permission denial\b/im.test(output))
      throw failed();
  }
  async openDeepLink(target, value) {
    const deviceSerial = serial(target.serial), pkg = packageName(target.packageName), url = deepLinkUrl(value);
    const file = await this.ready(deviceSerial);
    await this.requireInstalled(deviceSerial, pkg, file);
    const quotedUrl = `'${url.replaceAll("'", "'\\''")}'`;
    try {
      await this.commands.run([
        "-s",
        deviceSerial,
        "shell",
        "am",
        "start",
        "-a",
        "android.intent.action.VIEW",
        "-c",
        "android.intent.category.BROWSABLE",
        "-d",
        quotedUrl,
        "-p",
        pkg
      ], file);
    } catch {
      throw new SafeError("Could not open the link in the selected app. Check that the app supports this link and the device is connected.");
    }
  }
  async action(action, target, input) {
    const deviceSerial = serial(target.serial), pkg = packageName(target.packageName);
    if (action === "clear-data" || action === "uninstall") {
      const snapshot = readTransportSnapshot(input);
      if (!snapshot)
        throw new SafeError("Invalid ADB target snapshot.");
      const release = this.reserveProtectedOperation(snapshot);
      try {
        const { file, selector } = await this.protectedActionTarget(deviceSerial, pkg, snapshot);
        const command = action === "clear-data" ? "clear" : "uninstall";
        const output = await this.commands.run([...selector, command, "--user", String(snapshot.userId), pkg], file, true);
        if (!/^Success(?:\r?\n)?$/.test(output))
          throw new SafeError("The adb command failed.");
      } finally {
        release();
      }
      return;
    }
    if (action !== "launch" && action !== "stop" && action !== "restart")
      throw new SafeError("Invalid action.");
    const selectedAction = action;
    await this.ready(deviceSerial);
    await this.requireInstalled(deviceSerial, pkg);
    const prefix = ["-s", deviceSerial, "shell"];
    let component;
    if (selectedAction !== "stop") {
      const output = await this.commands.run([...prefix, "cmd", "package", "resolve-activity", "--brief", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", pkg]);
      const lines = output.trim().split(/\r?\n/);
      component = lines.at(-1)?.trim();
      const match = component?.match(/^([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+)\/(\.?[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)$/);
      if (!match || match[1] !== pkg)
        throw new SafeError("No valid launcher activity found.");
    }
    if (selectedAction !== "launch")
      await this.commands.run([...prefix, "am", "force-stop", pkg]);
    if (component)
      await this.commands.run([...prefix, "am", "start", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", "-n", component]);
  }
}

// service/logcat-controller.ts
import { randomUUID as randomUUID3 } from "node:crypto";

// shared/logcat-protocol.ts
var TOPIC = "logcat.batch";
var LIMITS = {
  entryChars: 8000,
  processNameChars: 256,
  bufferEntries: 5000,
  bufferChars: 2000000,
  eventChars: 40000,
  eventIntervalMs: 250,
  pendingEntries: 1000,
  pendingChars: 250000,
  snapshotChars: 180000,
  clipboardChars: 32000
};

// service/capture-executor.ts
class CaptureCommands {
  execute;
  graceMs;
  owned = new Map;
  constructor(execute, graceMs = 300) {
    this.execute = execute;
    this.graceMs = graceMs;
  }
  spawn(file, args) {
    let child;
    try {
      child = this.execute(file, args);
    } catch {
      throw new SafeError("Could not start adb.");
    }
    let finish;
    this.owned.set(child, { done: new Promise((resolve) => {
      finish = resolve;
    }) });
    child.once("close", () => {
      this.owned.delete(child);
      finish();
    });
    child.on("error", () => {});
    return child;
  }
  terminate(child) {
    const item = this.owned.get(child);
    if (!item)
      return;
    return item.terminating ??= (async () => {
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), this.graceMs);
      try {
        await item.done;
      } finally {
        clearTimeout(timer);
      }
    })();
  }
  async stopAll() {
    await Promise.all([...this.owned.keys()].map((child) => this.terminate(child)));
  }
  async simulatorPid(file, transportId) {
    const message = "Could not discover the simulator process. Use Android Simulator v0.42.0 or newer, then Stop and Start capture.";
    const child = this.spawn(file, ["-t", transportId, "jdwp"]);
    return new Promise((resolve, reject) => {
      let buffer = "", finished = false;
      const finish = (pid) => {
        if (finished)
          return;
        finished = true;
        clearTimeout(timer);
        Promise.resolve(this.terminate(child)).then(() => pid ? resolve(pid) : reject(new SafeError(message)));
      };
      const timer = setTimeout(() => finish(), 3000);
      child.stdout.setEncoding("utf8");
      child.stderr.resume();
      child.stdout.on("data", (chunk) => {
        if (finished)
          return;
        buffer += chunk;
        if (buffer.length > 4096) {
          finish();
          return;
        }
        let newline;
        while ((newline = buffer.indexOf(`
`)) !== -1) {
          const line = buffer.slice(0, newline).replace(/\r$/, "");
          buffer = buffer.slice(newline + 1);
          const pid = Number(line);
          if (/^[1-9]\d{0,9}$/.test(line) && Number.isSafeInteger(pid) && pid <= 2147483647) {
            finish(pid);
            return;
          }
        }
      });
      child.once("error", () => finish());
      child.once("close", () => finish());
    });
  }
  async run(file, args, timeoutMs = 8000) {
    const child = this.spawn(file, args);
    return new Promise((resolve, reject) => {
      let output = "", stderr = "", bytes = 0;
      let failure;
      const fail = (message) => {
        if (failure)
          return;
        failure = message;
        this.terminate(child);
      };
      const timer = setTimeout(() => fail("The adb command timed out."), timeoutMs);
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        if (failure)
          return;
        bytes += chunk.length;
        if (bytes > 1e6)
          fail("The adb response exceeds the size limit.");
        else
          output += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr = (stderr + chunk).slice(-4096);
      });
      child.once("error", () => fail("Could not start adb."));
      child.once("close", (code) => {
        clearTimeout(timer);
        if (failure)
          reject(new SafeError(failure));
        else if (code !== 0)
          reject(new SafeError(/unauthorized/i.test(stderr) ? "Device unauthorized. Confirm USB debugging on the device." : /offline/i.test(stderr) ? "Device is offline." : /not found|disconnected|no devices/i.test(stderr) ? "Device disconnected or unavailable." : "The adb command failed. Check the connection and permissions."));
        else
          resolve(output);
      });
    });
  }
}

// service/parser.ts
import { StringDecoder } from "node:string_decoder";
class ThreadtimeParser {
  accept;
  emit;
  processName;
  decoder = new StringDecoder("utf8");
  line = "";
  overflow = false;
  pending;
  context;
  constructor(accept, emit, processName = () => {
    return;
  }) {
    this.accept = accept;
    this.emit = emit;
    this.processName = processName;
  }
  write(chunk) {
    const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    for (const char of text) {
      if (char === `
`)
        this.consume();
      else if (this.line.length < LIMITS.entryChars)
        this.line += char;
      else
        this.overflow = true;
    }
  }
  consume() {
    const line = this.line.replace(/\r$/, "");
    const match = /^(\d\d-\d\d\s+\d\d:\d\d:\d\d\.\d+)\s+(\d+)\s+(\d+)\s+([VDIWEFA])\s+(.+?)\s*:\s?(.*)$/.exec(line);
    if (match) {
      this.flush();
      this.context = undefined;
      const pid = Number(match[2]);
      const tid = Number(match[3]);
      const accepted = Number.isSafeInteger(tid) && this.accept(pid);
      const processName = accepted ? this.processName(pid) : undefined;
      if (accepted)
        this.pending = {
          time: match[1],
          pid,
          tid,
          ...processName !== undefined && processName.length <= LIMITS.processNameChars ? { processName } : {},
          level: match[4] === "A" ? "F" : match[4],
          tag: match[5].slice(0, 256),
          text: match[6],
          truncated: this.overflow || match[5].length > 256
        };
      if (this.pending) {
        const { time, pid: pid2, tid: tid2, level, tag, processName: processName2 } = this.pending;
        this.context = { time, pid: pid2, tid: tid2, level, tag, ...processName2 !== undefined ? { processName: processName2 } : {} };
      }
    } else if (!line.startsWith("---------")) {
      if (this.pending) {
        const combined = this.pending.text + `
` + line;
        this.pending.text = combined.slice(0, LIMITS.entryChars);
        this.pending.truncated ||= this.overflow || combined.length > LIMITS.entryChars;
      } else if (this.context && this.accept(this.context.pid)) {
        this.pending = { ...this.context, text: line.slice(0, LIMITS.entryChars), truncated: this.overflow || line.length > LIMITS.entryChars };
      }
    }
    this.line = "";
    this.overflow = false;
  }
  flush() {
    if (this.pending) {
      const entry = this.pending;
      this.pending = undefined;
      this.emit(entry);
    }
  }
  reset() {
    this.decoder = new StringDecoder("utf8");
    this.line = "";
    this.overflow = false;
    this.pending = undefined;
    this.context = undefined;
  }
  end() {
    this.write(this.decoder.end());
    if (this.line || this.overflow)
      this.consume();
    this.flush();
  }
}
function parseProcesses(output, packageName2) {
  const lines = output.trim().split(/\r?\n/);
  const header = lines.shift()?.trim().split(/\s+/) ?? [];
  const pid = header.indexOf("PID");
  const name = header.findIndex((value) => ["NAME", "CMD", "CMDLINE", "COMMAND", "ARGS"].includes(value));
  if (pid < 0 || name < 0)
    throw new Error("ps header");
  const processes = new Map;
  for (const line of lines) {
    const fields = line.trim().split(/\s+/);
    const processName = fields[name] ?? "";
    const value = Number(fields[pid]);
    if ((processName === packageName2 || processName.startsWith(packageName2 + ":")) && Number.isSafeInteger(value) && value > 0 && !processes.has(value)) {
      processes.set(value, processName.length <= LIMITS.processNameChars ? processName : undefined);
    }
    if (processes.size > 1024)
      throw new Error("ps process limit");
  }
  return new Map([...processes].sort(([a], [b]) => a - b));
}

// service/logcat-controller.ts
class CaptureConflict extends SafeError {
}
var WAITING = "Waiting for app processes…";

class LogcatController {
  options;
  commands;
  epoch = 0;
  closed = false;
  validating = false;
  cleanup;
  pollTimer;
  flushTimer;
  eventTimer;
  pending = [];
  pendingChars = 0;
  entries = [];
  chars = 0;
  sending = false;
  dirty = false;
  lastEmit = 0;
  parser;
  processes = new Map;
  state = {
    instanceId: randomUUID3(),
    runId: 0,
    revision: 0,
    status: "idle",
    serial: null,
    packageName: null,
    pids: [],
    message: "Capture has not started.",
    lastSeq: 0,
    clearedThroughSeq: 0,
    dropped: { buffer: 0, delivery: 0, truncated: 0 }
  };
  constructor(options) {
    this.options = options;
    this.commands = new CaptureCommands(options.executor);
  }
  changed() {
    this.state.revision++;
    this.dirty = true;
    this.schedule();
  }
  snapshot() {
    const state = structuredClone(this.state);
    const entries = [];
    let size = JSON.stringify({ state, entries, firstSeq: 0, lastSeq: state.lastSeq, omitted: this.entries.length }).length + 64;
    for (let i = this.entries.length - 1;i >= 0; i--) {
      const entry = this.entries[i];
      const cost = JSON.stringify(entry).length + 1;
      if (size + cost > LIMITS.snapshotChars)
        break;
      size += cost;
      entries.push(entry);
    }
    entries.reverse();
    return { state, entries, firstSeq: entries[0]?.seq ?? 0, lastSeq: state.lastSeq, omitted: this.entries.length - entries.length };
  }
  schedule(delay = LIMITS.eventIntervalMs) {
    if (this.closed || this.sending || this.eventTimer || !this.dirty)
      return;
    this.eventTimer = setTimeout(() => {
      this.eventTimer = undefined;
      this.deliver();
    }, Math.max(delay, LIMITS.eventIntervalMs - (Date.now() - this.lastEmit)));
  }
  async deliver() {
    if (this.closed || this.sending || !this.dirty)
      return;
    const entries = [];
    let size = JSON.stringify({ state: this.state, entries }).length + 32;
    while (this.pending.length) {
      const entry = this.pending[0];
      const cost = JSON.stringify(entry).length + 1;
      if (size + cost > LIMITS.eventChars) {
        if (entries.length)
          break;
        this.pending.shift();
        this.pendingChars -= this.cost(entry);
        this.state.dropped.delivery++;
        this.state.revision++;
        continue;
      }
      size += cost;
      entries.push(this.pending.shift());
      this.pendingChars -= this.cost(entry);
    }
    const batch = { state: structuredClone(this.state), entries };
    this.dirty = false;
    this.sending = true;
    this.lastEmit = Date.now();
    let delay = LIMITS.eventIntervalMs;
    try {
      await this.options.emit(TOPIC, batch);
    } catch {
      if (batch.state.runId === this.state.runId) {
        const lost = entries.filter((entry) => entry.seq > this.state.clearedThroughSeq).length;
        if (lost) {
          this.state.dropped.delivery += lost;
          this.state.revision++;
        }
        this.dirty = true;
        delay = 1000;
      }
    } finally {
      this.sending = false;
      this.dirty ||= this.pending.length > 0;
      this.schedule(delay);
    }
  }
  cost(entry) {
    return entry.text.length + entry.tag.length + entry.time.length + (entry.processName?.length ?? 0) + 100;
  }
  append(data, epoch) {
    if (epoch !== this.epoch || this.closed)
      return;
    const entry = { ...data, seq: ++this.state.lastSeq, runId: this.state.runId };
    if (entry.truncated)
      this.state.dropped.truncated++;
    const cost = this.cost(entry);
    this.entries.push(entry);
    this.chars += cost;
    while (this.entries.length > LIMITS.bufferEntries || this.chars > LIMITS.bufferChars) {
      this.chars -= this.cost(this.entries.shift());
      this.state.dropped.buffer++;
    }
    this.pending.push(entry);
    this.pendingChars += cost;
    while (this.pending.length > LIMITS.pendingEntries || this.pendingChars > LIMITS.pendingChars) {
      this.pendingChars -= this.cost(this.pending.shift());
      this.state.dropped.delivery++;
    }
    this.changed();
  }
  requireIdentity(identity) {
    if (!this.state.runId || identity.runId !== this.state.runId || identity.instanceId !== this.state.instanceId) {
      throw new CaptureConflict("This capture is no longer current.");
    }
  }
  resetBuffer() {
    this.entries = [];
    this.chars = 0;
    this.pending = [];
    this.pendingChars = 0;
  }
  clear(identity) {
    this.requireIdentity(identity);
    this.parser?.flush();
    this.parser?.reset();
    this.resetBuffer();
    this.state.clearedThroughSeq = this.state.lastSeq;
    this.changed();
    return this.snapshot();
  }
  endCapture() {
    ++this.epoch;
    clearTimeout(this.pollTimer);
    clearTimeout(this.flushTimer);
    this.parser = undefined;
    this.processes.clear();
    this.state.pids = [];
  }
  cleanUp() {
    return this.cleanup ??= this.commands.stopAll().finally(() => {
      this.cleanup = undefined;
    });
  }
  async stop(identity) {
    this.requireIdentity(identity);
    if (this.state.status === "stopping")
      await this.cleanup;
    else if (this.state.status !== "idle") {
      if (this.state.status !== "error") {
        this.parser?.flush();
        this.endCapture();
      }
      const epoch = this.epoch;
      this.state.status = "stopping";
      this.state.message = "Stopping capture…";
      this.changed();
      await this.cleanUp();
      if (!this.closed && epoch === this.epoch && this.state.status === "stopping") {
        this.state.status = "idle";
        this.state.message = "Capture stopped.";
        this.changed();
      }
    }
    return this.snapshot();
  }
  async start(target) {
    if (this.closed)
      throw new SafeError("The service has stopped.");
    if (this.state.status === "error")
      throw new CaptureConflict("Stop the failed capture before starting again.");
    if (this.validating || this.cleanup || this.state.status !== "idle") {
      throw new CaptureConflict("A capture is already active or stopping.");
    }
    const selected = { serial: serial(target.serial), packageName: packageName(target.packageName) };
    this.validating = true;
    let source;
    try {
      source = { ...selected, ...await this.options.captureSource(selected) };
    } finally {
      this.validating = false;
    }
    if (this.closed)
      throw new SafeError("The service has stopped.");
    const epoch = ++this.epoch;
    this.resetBuffer();
    Object.assign(this.state, selected, {
      runId: this.state.runId + 1,
      status: "starting",
      pids: [],
      message: WAITING,
      lastSeq: 0,
      clearedThroughSeq: 0,
      dropped: { buffer: 0, delivery: 0, truncated: 0 }
    });
    this.changed();
    try {
      if (source.transportId) {
        const pid = await this.commands.simulatorPid(source.file, source.transportId);
        if (epoch !== this.epoch)
          return this.snapshot();
        await this.options.verifySimulatorCapture(source, source.file, source.transportId);
        if (epoch !== this.epoch)
          return this.snapshot();
        this.processes = new Map([[pid, source.packageName]]);
        this.state.pids = [pid];
        this.state.message = "Capture started. Stop and Start capture after the simulator app restarts.";
      } else
        await this.poll(source, epoch);
      if (epoch !== this.epoch)
        return this.snapshot();
      const child = this.commands.spawn(source.file, [source.transportId ? "-t" : "-s", source.transportId ?? source.serial, "logcat", "-v", "threadtime", "-T", "1"]);
      const parser = new ThreadtimeParser((pid) => this.processes.has(pid), (entry) => this.append(entry, epoch), (pid) => this.processes.get(pid));
      this.parser = parser;
      child.stdout.on("data", (chunk) => {
        if (epoch === this.epoch)
          parser.write(chunk);
      });
      child.stderr.resume();
      child.once("error", () => {
        this.fail(epoch, "Could not start adb.");
      });
      child.once("close", () => {
        if (epoch !== this.epoch)
          return;
        parser.end();
        this.fail(epoch, "Logcat reading stopped. Check the connection and restart capture.");
      });
      this.state.status = "running";
      this.changed();
      const flush = () => {
        if (epoch !== this.epoch)
          return;
        parser.flush();
        this.flushTimer = setTimeout(flush, 200);
      };
      this.flushTimer = setTimeout(flush, 200);
      if (!source.transportId)
        this.schedulePoll(source, epoch);
    } catch (error) {
      await this.fail(epoch, this.processFailure(error));
    }
    return this.snapshot();
  }
  async poll(source, epoch) {
    const args = ["-s", source.serial, "shell", "ps"];
    let processes;
    try {
      processes = parseProcesses(await this.commands.run(source.file, [...args, "-A"]), source.packageName);
    } catch {
      if (epoch !== this.epoch)
        return;
      this.state.pids = [];
      this.processes.clear();
      this.changed();
      processes = parseProcesses(await this.commands.run(source.file, args), source.packageName);
    }
    if (epoch !== this.epoch)
      return;
    const pids = [...processes.keys()];
    const message = processes.size ? "Capture started." : WAITING;
    const changed = message !== this.state.message || pids.length !== this.state.pids.length || pids.some((pid, i) => pid !== this.state.pids[i]);
    this.processes = processes;
    this.state.pids = pids;
    this.state.message = message;
    if (changed)
      this.changed();
  }
  schedulePoll(source, epoch) {
    this.pollTimer = setTimeout(async () => {
      if (epoch !== this.epoch)
        return;
      try {
        await this.poll(source, epoch);
        if (epoch === this.epoch)
          this.schedulePoll(source, epoch);
      } catch (error) {
        await this.fail(epoch, this.processFailure(error));
      }
    }, this.options.pollMs ?? 1000);
  }
  processFailure(error) {
    return error instanceof SafeError ? error.message : "Could not get device processes.";
  }
  async fail(epoch, message) {
    if (epoch !== this.epoch)
      return;
    this.parser?.flush();
    this.endCapture();
    this.state.status = "error";
    this.state.message = message;
    this.changed();
    await this.cleanUp();
  }
  async shutdown() {
    this.closed = true;
    this.endCapture();
    clearTimeout(this.eventTimer);
    await this.cleanUp();
  }
}

// service/screenshot.ts
var PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
var SCREENSHOT_TIMEOUT_MS = 8000;
function isPng(data) {
  return data.length >= 45 && data.subarray(0, 8).equals(PNG_SIGNATURE) && data.readUInt32BE(8) === 13 && data.subarray(12, 16).equals(Buffer.from("IHDR")) && data.readUInt32BE(16) > 0 && data.readUInt32BE(20) > 0 && data.readUInt32BE(data.length - 12) === 0 && data.subarray(data.length - 8, data.length - 4).equals(Buffer.from("IEND"));
}
async function captureScreenshot(executor, file, serial2) {
  let child;
  try {
    child = executor(file, ["-s", serial2, "exec-out", "screencap", "-p"]);
  } catch {
    throw new SafeError("Could not start adb.");
  }
  return new Promise((resolve, reject) => {
    let chunks = [], bytes = 0, settled = false;
    const finish = (error) => {
      if (settled)
        return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        chunks = [];
        try {
          child.kill("SIGKILL");
        } catch {}
        reject(new SafeError(error));
        return;
      }
      const png = Buffer.concat(chunks, bytes);
      chunks = [];
      if (!isPng(png))
        reject(new SafeError("The adb screenshot is invalid."));
      else
        resolve({ pngBase64: png.toString("base64") });
    };
    const timer = setTimeout(() => finish("The adb screenshot timed out."), SCREENSHOT_TIMEOUT_MS);
    child.stdout.on("data", (chunk) => {
      if (settled)
        return;
      bytes += chunk.length;
      if (bytes > SCREENSHOT_MAX_BYTES)
        finish("The adb screenshot exceeds the size limit.");
      else
        chunks.push(chunk);
    });
    child.stdout.on("error", () => finish("Could not read the adb screenshot."));
    child.stderr.on("data", () => {});
    child.stderr.on("error", () => finish("Could not read the adb screenshot."));
    child.on("error", () => finish("Could not start adb."));
    child.once("close", (code) => finish(code === 0 ? undefined : "The adb screenshot failed."));
  });
}

// service/screenshot-clipboard.ts
import { execFile } from "node:child_process";
import { randomUUID as randomUUID4 } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { mkdtemp as mkdtemp2, rm as rm2, writeFile } from "node:fs/promises";
import { tmpdir as tmpdir2 } from "node:os";
import { join as join3 } from "node:path";
var OSASCRIPT = "/usr/bin/osascript";
var COPY_TTL_MS = 5 * 60 * 1000;
var COPY_SCRIPT = `ObjC.import('AppKit');
ObjC.import('Foundation');
function run(argv) {
  const data = $.NSData.dataWithContentsOfFile(argv[0]);
  if (!data || data.isNil()) throw new Error('PNG data is unavailable');
  const pasteboard = $.NSPasteboard.generalPasteboard;
  pasteboard.clearContents;
  if (!pasteboard.setDataForType(data, $.NSPasteboardTypePNG)) throw new Error('PNG clipboard write failed');
}`;
var executableAvailable = (file) => {
  accessSync(file, constants.X_OK);
  return statSync(file).isFile();
};
var execute = (file, args, options) => new Promise((resolve, reject) => {
  execFile(file, args, options, (error) => {
    if (error)
      reject(error);
    else
      resolve();
  });
});

class ScreenshotClipboard {
  options;
  latest;
  timer;
  constructor(options = {}) {
    this.options = options;
  }
  remember(pngBase64) {
    this.dispose();
    if (!this.isSupported())
      return;
    if (!pngBase64.length || pngBase64.length > 4 * Math.ceil(SCREENSHOT_MAX_BYTES / 3) || Buffer.byteLength(pngBase64, "base64") > SCREENSHOT_MAX_BYTES)
      return;
    const id = randomUUID4();
    const ttlMs = this.options.ttlMs ?? COPY_TTL_MS;
    this.latest = { id, pngBase64, expiresAt: this.now() + ttlMs };
    this.timer = setTimeout(() => {
      if (this.latest?.id === id)
        this.dispose();
    }, ttlMs);
    this.timer.unref();
    return id;
  }
  async copy(id) {
    if (!this.isSupported())
      throw new SafeError("Copying PNG to the clipboard is unavailable on this system.");
    const capture = this.latest;
    const expired = capture !== undefined && this.now() >= capture.expiresAt;
    if (expired)
      this.dispose();
    if (typeof id !== "string" || !capture || capture.id !== id || expired) {
      throw new SafeError("The screenshot is no longer available to copy.");
    }
    const pngBase64 = capture.pngBase64;
    try {
      const directory = await mkdtemp2(join3(tmpdir2(), "adb-hub-screenshot-"));
      try {
        const path = join3(directory, "screenshot.png");
        await writeFile(path, pngBase64, { encoding: "base64", mode: 384, flag: "wx" });
        await (this.options.execute ?? execute)(OSASCRIPT, ["-l", "JavaScript", "-e", COPY_SCRIPT, path], {
          shell: false,
          timeout: 8000,
          maxBuffer: 16 * 1024,
          killSignal: "SIGKILL"
        });
      } finally {
        await rm2(directory, { recursive: true, force: true });
      }
    } catch {
      throw new SafeError("Failed to copy PNG to the clipboard.");
    }
  }
  dispose() {
    if (this.timer !== undefined)
      clearTimeout(this.timer);
    this.timer = undefined;
    this.latest = undefined;
  }
  isSupported() {
    if ((this.options.platform ?? process.platform) !== "darwin")
      return false;
    try {
      return (this.options.executableAvailable ?? executableAvailable)(OSASCRIPT);
    } catch {
      return false;
    }
  }
  now() {
    return (this.options.now ?? Date.now)();
  }
}

// service/server.ts
function captureIdentity(body) {
  const { instanceId, runId } = body;
  if (typeof instanceId !== "string" || typeof runId !== "number" || !Number.isSafeInteger(runId) || runId < 0) {
    throw new SafeError("Invalid capture identity.");
  }
  return { instanceId, runId };
}
function createAdbHubServer(options) {
  if (!options.token)
    throw new SafeError("Service token is not configured.");
  const controller = new Controller(options.executor);
  let recovering = false;
  let wifiBusy = false;
  const screenshotClipboard = options.screenshotClipboard ?? new ScreenshotClipboard;
  const packagesChanged = () => {
    Promise.resolve().then(() => options.emit(PACKAGES_CHANGED)).catch(() => {});
  };
  const installer = new ApkInstaller({
    executor: options.executor,
    transport: controller,
    onInstalled: packagesChanged
  });
  const logcat = new LogcatController({
    executor: options.executor,
    emit: options.emit,
    pollMs: options.logcatPollMs,
    captureSource: (target) => controller.captureSource(target),
    verifySimulatorCapture: (target, file, transportId) => controller.verifySimulatorCapture(target, file, transportId)
  });
  const server = createServer(async (req, res) => {
    const reply = (status, data) => {
      if (!res.destroyed) {
        res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify(data));
      }
    };
    if (req.headers.authorization !== `Bearer ${options.token}`) {
      reply(401, { message: "Authorization required." });
      req.resume();
      return;
    }
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        reply(200, {});
        return;
      }
      if (req.method === "GET" && url.pathname === "/devices") {
        if (recovering)
          throw new SafeError("ADB recovery is in progress.");
        reply(200, { devices: await controller.devices() });
        return;
      }
      if (req.method === "GET" && url.pathname === "/packages") {
        reply(200, { packages: await controller.packages(url.searchParams.get("serial")) });
        return;
      }
      if (req.method === "GET" && url.pathname === "/action-target") {
        const snapshot = await controller.actionTarget({ serial: url.searchParams.get("serial"), packageName: url.searchParams.get("packageName") });
        controller.assertTransportGeneration(snapshot.generation);
        reply(200, snapshot);
        return;
      }
      if (req.method === "GET" && url.pathname === "/permissions") {
        reply(200, await controller.permissions({ serial: url.searchParams.get("serial"), packageName: url.searchParams.get("packageName") }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/app-details") {
        reply(200, await controller.appDetails({ serial: url.searchParams.get("serial"), packageName: url.searchParams.get("packageName") }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/apk/target") {
        const snapshot = await installer.target(url.searchParams.get("serial"));
        controller.assertTransportGeneration(snapshot.generation);
        reply(200, snapshot);
        return;
      }
      if (req.method === "GET" && url.pathname === "/apk/status") {
        reply(200, installer.status(url.searchParams.get("id")));
        return;
      }
      if (req.method === "GET" && url.pathname === "/logcat/state") {
        reply(200, logcat.snapshot());
        return;
      }
      if (req.method !== "POST" || !["/adb/restart-server", "/adb/reconnect-offline", "/adb/wifi/pair", "/adb/wifi/connect", "/actions", "/permissions/settings", "/permissions/change", "/deep-links/open", "/screenshot", "/screenshot/copy", "/apk/start", "/apk/chunk", "/apk/commit", "/apk/cancel", "/selection-changed", "/project-apps-changed", "/logcat/start", "/logcat/stop", "/logcat/clear"].includes(url.pathname)) {
        reply(404, { message: "Route not found." });
        req.resume();
        return;
      }
      const chunks = [];
      let bytes = 0;
      const bodyLimit = url.pathname === "/apk/chunk" ? 64000 : 8192;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > bodyLimit) {
          reply(413, { message: "Request is too large." });
          req.resume();
          return;
        }
        chunks.push(chunk);
      }
      let body;
      try {
        const raw = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes));
        const parsed = JSON.parse(raw || "{}");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
          throw new Error;
        body = parsed;
      } catch {
        throw new SafeError("Invalid JSON object.");
      }
      if (url.pathname === "/adb/restart-server" || url.pathname === "/adb/reconnect-offline") {
        if (Object.keys(body).length)
          throw new SafeError("Expected an empty object.");
        if (recovering)
          throw new SafeError("ADB recovery is in progress.");
        if (wifiBusy)
          throw new SafeError("An ADB Wi-Fi operation is in progress.");
        if (url.pathname === "/adb/restart-server")
          res.setTimeout(18000);
        recovering = true;
        try {
          await controller.recoverAdb(url.pathname === "/adb/restart-server" ? "restart-server" : "reconnect-offline");
        } finally {
          recovering = false;
        }
        reply(200, { ok: true });
        return;
      }
      if (url.pathname === "/adb/wifi/pair" || url.pathname === "/adb/wifi/connect") {
        if (recovering)
          throw new SafeError("ADB recovery is in progress.");
        if (wifiBusy)
          throw new SafeError("An ADB Wi-Fi operation is in progress.");
        wifiBusy = true;
        try {
          reply(200, url.pathname === "/adb/wifi/pair" ? await controller.pairWifi(body.address, body.code) : await controller.connectWifi(body.address));
        } finally {
          wifiBusy = false;
        }
        return;
      }
      if (url.pathname === "/logcat/start") {
        reply(200, await logcat.start({ serial: body.serial, packageName: body.packageName }));
        return;
      }
      if (url.pathname === "/logcat/stop") {
        reply(200, await logcat.stop(captureIdentity(body)));
        return;
      }
      if (url.pathname === "/logcat/clear") {
        reply(200, logcat.clear(captureIdentity(body)));
        return;
      }
      if (url.pathname === "/apk/start") {
        reply(200, await installer.start(body));
        return;
      }
      if (url.pathname === "/apk/chunk") {
        reply(200, await installer.chunk(body));
        return;
      }
      if (url.pathname === "/apk/commit") {
        reply(200, installer.commit(body.id, body.replace));
        return;
      }
      if (url.pathname === "/apk/cancel") {
        await installer.cancel(body.id);
        reply(200, { ok: true });
        return;
      }
      if (url.pathname === "/screenshot") {
        const { file, serial: serial2 } = await controller.readyDevice(body.serial);
        const { pngBase64 } = await captureScreenshot(options.executor, file, serial2);
        const copyId = screenshotClipboard.remember(pngBase64);
        reply(200, { pngBase64, copyId });
        return;
      }
      if (url.pathname === "/screenshot/copy") {
        if (Object.keys(body).length !== 1 || !Object.hasOwn(body, "copyId"))
          throw new SafeError("Expected only a screenshot copy ID.");
        await screenshotClipboard.copy(body.copyId);
        reply(200, { ok: true });
        return;
      }
      if (url.pathname === "/permissions/settings") {
        await controller.openPermissionSettings({ serial: body.serial, packageName: body.packageName }, body.userId);
      } else if (url.pathname === "/permissions/change") {
        await controller.changePermission({ serial: body.serial, packageName: body.packageName }, body.userId, body.permission, body.change);
      } else if (url.pathname === "/deep-links/open") {
        await controller.openDeepLink({ serial: body.serial, packageName: body.packageName }, body.url);
      } else if (url.pathname === "/selection-changed" || url.pathname === "/project-apps-changed") {
        if (Object.keys(body).length)
          throw new SafeError("Expected an empty object.");
        await options.emit(url.pathname === "/selection-changed" ? SELECTION_CHANGED : PROJECT_APPS_CHANGED);
      } else if (url.pathname === "/actions") {
        await controller.action(body.action, { serial: body.serial, packageName: body.packageName }, body.snapshot);
        if (body.action === "uninstall")
          packagesChanged();
      } else {
        reply(404, { message: "Route not found." });
        return;
      }
      reply(200, { ok: true });
    } catch (error) {
      reply(error instanceof CaptureConflict ? 409 : error instanceof SafeError ? 400 : 500, { message: error instanceof SafeError ? error.message : "Request failed." });
    }
  });
  server.requestTimeout = 1e4;
  server.headersTimeout = 1e4;
  server.timeout = 15000;
  return {
    server,
    listen: (port = 0) => new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject);
        resolve(server.address().port);
      });
    }),
    close: async () => {
      screenshotClipboard.dispose();
      controller.shutdown();
      server.closeAllConnections();
      await Promise.all([installer.shutdown(), logcat.shutdown(), new Promise((resolve) => server.close(() => resolve()))]);
    }
  };
}

// service/main.ts
var port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
var token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? "";
if (!Number.isInteger(port) || port < 1 || port > 65535 || !token)
  process.exit(1);
var host = createServiceHost({ env: process.env });
var service = createAdbHubServer({ token, executor: realExecutor, emit: (topic, batch) => {
  if (!batch)
    return host.emit(topic);
  return host.emit(topic, { state: { ...batch.state }, entries: batch.entries.map((entry) => ({ ...entry })) });
} });
var stopping = false;
var shutdown = async () => {
  if (stopping)
    return;
  stopping = true;
  await service.close();
  process.exit(0);
};
process.once("SIGTERM", () => {
  shutdown();
});
process.once("SIGINT", () => {
  shutdown();
});
service.listen(port).catch(async () => {
  await service.close();
  process.exit(1);
});
