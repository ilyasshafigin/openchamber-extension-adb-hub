import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, open, rm, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANDROID_USER_CHANGED, APK_CHUNK_BYTES, APK_MAX_BYTES, TRANSPORT_TARGET_CHANGED, TRANSPORT_UPDATE_REQUIRED, readTransportSnapshot, type ApkJobStatus, type TransportSnapshot } from "../shared/protocol";
import type { Controller } from "./controller";
import { SafeError, type Executor } from "./executor";

type TerminalStatus = Extract<ApkJobStatus, { state: "failed" }> | { state: "installed" | "outcome-unknown" };
type InstallResult = TerminalStatus | { state: "replacement-required" };
type Job = {
  id: string;
  serial: string;
  snapshot: TransportSnapshot;
  size: number;
  offset: number;
  signature: Buffer;
  phase: "preparing" | "uploading" | "installing" | "replacement-required" | "disposing";
  directory?: string;
  path?: string;
  handle?: FileHandle;
  timer?: ReturnType<typeof setTimeout>;
  pending?: Promise<unknown>;
  cleanup?: Promise<void>;
  cleanupRetry?: ReturnType<typeof setTimeout>;
  stopInstall?: () => void;
};

const zipSignature = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const maxInstallOutputBytes = 64 * 1024;
const cleanupRetryDelaysMs = [50, 200] as const;

function isAlreadyInstalled(line: string): boolean {
  const prefix = "adb: failed to install ";
  if (line.startsWith(prefix)) {
    const end = line.indexOf(": ", prefix.length);
    if (end === -1) return false;
    line = line.slice(end + 2);
  }
  return /^Failure \[INSTALL_FAILED_ALREADY_EXISTS(?:: [^\r\n]*)?\]$/.test(line);
}

function object(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw new SafeError("Invalid APK request.");
  return input as Record<string, unknown>;
}

function decodeChunk(value: unknown): Buffer {
  const invalid = () => new SafeError("Invalid APK chunk.");
  if (typeof value !== "string" || value.length === 0 || value.length > 4 * Math.ceil(APK_CHUNK_BYTES / 3)) throw invalid();
  const data = Buffer.from(value, "base64");
  if (data.length > APK_CHUNK_BYTES || data.toString("base64") !== value) throw invalid();
  return data;
}

export class ApkInstaller {
  private active?: Job;
  private terminal?: { id: string; status: TerminalStatus; timer: ReturnType<typeof setTimeout> };
  private closed = false;

  constructor(private options: {
    executor: Executor;
    transport: Pick<Controller, "transportTarget" | "assertTransportGeneration" | "reserveProtectedOperation">;
    onInstalled: () => void;
    uploadTtlMs?: number;
    installTimeoutMs?: number;
    terminalTtlMs?: number;
    removeTemporaryDirectory?: (directory: string) => Promise<void>;
  }) {}

  async target(serial: unknown): Promise<TransportSnapshot> {
    if (this.closed) throw new SafeError("The APK installer is unavailable.");
    const { snapshot } = await this.options.transport.transportTarget(serial);
    this.options.transport.assertTransportGeneration(snapshot.generation);
    return snapshot;
  }

  async start(input: unknown): Promise<{ id: string }> {
    const { serial, snapshot: rawSnapshot, size } = object(input);
    const snapshot = readTransportSnapshot(rawSnapshot);
    if (typeof serial !== "string" || !snapshot) throw new SafeError("Invalid APK installation target.");
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < zipSignature.length || size > APK_MAX_BYTES) {
      throw new SafeError("Invalid APK size.");
    }
    if (this.closed) throw new SafeError("The APK installer is unavailable.");
    this.options.transport.assertTransportGeneration(snapshot.generation);
    if (this.active) throw new SafeError("An APK upload or install is already in progress.");

    const job: Job = { id: randomUUID(), serial, snapshot, size, offset: 0, signature: Buffer.alloc(zipSignature.length), phase: "preparing" };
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

  private async prepare(job: Job): Promise<void> {
    await this.options.transport.transportTarget(job.serial, job.snapshot);
    this.options.transport.assertTransportGeneration(job.snapshot.generation);
    if (this.closed) throw new SafeError("The APK installer is unavailable.");
    job.directory = await mkdtemp(join(tmpdir(), "adb-hub-apk-"));
    job.path = join(job.directory, `${job.id}.apk`);
    job.handle = await open(job.path, "wx", 0o600);
    if (this.closed) throw new SafeError("The APK installer is unavailable.");
    job.phase = "uploading";
    this.armExpiry(job);
  }

  private armExpiry(job: Job): void {
    clearTimeout(job.timer);
    job.timer = setTimeout(() => { void this.dispose(job).catch(() => {}); }, this.options.uploadTtlMs ?? 10 * 60_000);
    job.timer.unref();
  }

  async chunk(input: unknown): Promise<{ offset: number }> {
    const { id, offset, base64 } = object(input);
    const job = this.getStagedJob(id, "uploading");
    if (job.pending) throw new SafeError("An APK chunk is already being written.");
    if (offset !== job.offset) throw new SafeError("Invalid APK chunk offset.");
    const data = decodeChunk(base64);
    if (job.offset + data.length > job.size) throw new SafeError("The APK chunk exceeds the declared size.");

    const write = this.writeChunk(job, data);
    job.pending = write;
    try {
      await write;
    } catch {
      await this.dispose(job);
      throw new SafeError("Could not write the APK chunk.");
    }
    job.pending = undefined;
    if (job.phase !== "uploading") throw new SafeError("The APK upload is no longer available.");
    return { offset: job.offset };
  }

  private async writeChunk(job: Job, data: Buffer): Promise<void> {
    if (!job.handle) throw new SafeError("The APK upload is no longer available.");
    let written = 0;
    while (written < data.length) {
      const { bytesWritten } = await job.handle.write(data, written, data.length - written, job.offset + written);
      if (!bytesWritten) throw new SafeError("Could not write the APK chunk.");
      written += bytesWritten;
    }
    if (job.offset < zipSignature.length) data.copy(job.signature, job.offset);
    job.offset += written;
  }

  commit(id: unknown, replace?: unknown): { state: "installing" } {
    if (replace !== undefined && replace !== true) throw new SafeError("Invalid APK replacement confirmation.");
    const job = this.getStagedJob(id, replace ? "replacement-required" : "uploading");
    try { this.options.transport.assertTransportGeneration(job.snapshot.generation); }
    catch (error) {
      void this.dispose(job).catch(() => {});
      throw error;
    }
    if (job.pending || job.offset !== job.size) throw new SafeError("The APK upload is incomplete.");
    if (!job.signature.equals(zipSignature)) throw new SafeError("The upload does not have an APK ZIP signature.");

    const release = this.options.transport.reserveProtectedOperation(job.snapshot);
    job.phase = "installing";
    clearTimeout(job.timer);
    const install = this.install(job, replace === true).finally(release);
    job.pending = install;
    void install.then(status => {
      job.pending = undefined;
      if (status.state === "replacement-required" && !this.closed) {
        job.phase = "replacement-required";
        this.armExpiry(job);
        return;
      }
      if (!this.closed && status.state !== "replacement-required") this.remember(job.id, status);
      return this.dispose(job);
    }).catch(() => {});
    return { state: "installing" };
  }

  status(id: unknown): ApkJobStatus {
    if (typeof id === "string" && this.active?.id === id) {
      const { phase } = this.active;
      if (phase === "uploading" || phase === "installing" || phase === "replacement-required") return { state: phase };
    }
    if (this.terminal && this.terminal.id === id) return { ...this.terminal.status };
    throw new SafeError("The APK job is no longer available.");
  }

  async cancel(id: unknown): Promise<void> {
    await this.dispose(this.getStagedJob(id, "uploading", "replacement-required"));
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    clearTimeout(this.terminal?.timer);
    this.terminal = undefined;
    const job = this.active;
    if (!job) return;
    job.stopInstall?.();
    job.cleanupRetry?.ref();
    await this.dispose(job);
  }

  private getStagedJob(id: unknown, ...phases: Job["phase"][]): Job {
    const job = this.active;
    if (typeof id !== "string" || !job || job.id !== id || !phases.includes(job.phase)) {
      throw new SafeError("The APK upload is no longer available.");
    }
    return job;
  }

  private dispose(job: Job): Promise<void> {
    if (job.cleanup) return job.cleanup;
    job.phase = "disposing";
    clearTimeout(job.timer);
    job.cleanup = (async () => {
      await job.pending?.catch(() => {});
      await this.cleanTemporaryFiles(job);
      if (this.active === job) this.active = undefined;
    })().catch(error => {
      job.cleanup = undefined;
      throw error;
    });
    return job.cleanup;
  }

  private async cleanTemporaryFiles(job: Job): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        try {
          await job.handle?.close();
          job.handle = undefined;
        } finally {
          if (job.directory) {
            if (this.options.removeTemporaryDirectory) await this.options.removeTemporaryDirectory(job.directory);
            else await rm(job.directory, { recursive: true, force: true });
            job.directory = undefined;
          }
        }
        return;
      } catch {
        const delay = cleanupRetryDelaysMs[attempt];
        if (delay === undefined) throw new SafeError("Could not clean up the temporary APK.");
        await new Promise<void>(resolve => {
          job.cleanupRetry = setTimeout(resolve, delay);
          if (!this.closed) job.cleanupRetry.unref();
        });
        job.cleanupRetry = undefined;
      }
    }
  }

  private remember(id: string, status: TerminalStatus): void {
    clearTimeout(this.terminal?.timer);
    const timer = setTimeout(() => { if (this.terminal?.id === id) this.terminal = undefined; }, this.options.terminalTtlMs ?? 60_000);
    timer.unref();
    this.terminal = { id, status, timer };
    if (status.state === "installed") void Promise.resolve().then(this.options.onInstalled).catch(() => {});
  }

  private async install(job: Job, replace: boolean): Promise<InstallResult> {
    if (!job.path) return { state: "failed", message: "The APK upload is no longer available." };
    let file: string;
    let simulator: boolean;
    try { ({ file, simulator } = await this.options.transport.transportTarget(job.serial, job.snapshot, true)); }
    catch (error) {
      const message = error instanceof SafeError && [TRANSPORT_TARGET_CHANGED, TRANSPORT_UPDATE_REQUIRED, ANDROID_USER_CHANGED].includes(error.message)
        ? error.message : "Could not verify the selected device and Android user for installation.";
      return { state: "failed", message };
    }
    if (this.closed) return { state: "failed", message: "The APK installer is unavailable." };

    let child: ChildProcessWithoutNullStreams;
    const allowReplacement = replace || simulator;
    try {
      child = this.options.executor(file, ["-t", job.snapshot.transportId, "install", "--no-incremental", allowReplacement ? "-r" : "-R", "--user", String(job.snapshot.userId), job.path]);
    } catch { return { state: "failed", message: "Could not start adb." }; }

    return new Promise(resolve => {
      let stdout = "", stderr = "", bytes = 0, stopped: string | undefined, outcomeUnknown = false;
      const stop = (message: string, unknown = false) => {
        if (stopped) return;
        stopped = message;
        outcomeUnknown = unknown;
        child.kill("SIGKILL");
      };
      job.stopInstall = () => stop("The APK installer is unavailable.");
      const timer = setTimeout(() => stop("adb install timed out; check the device for the result.", true), this.options.installTimeoutMs ?? 120_000);
      const count = (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxInstallOutputBytes) stop("The adb install response exceeds the size limit.", true);
      };
      child.stdout.on("data", (chunk: Buffer) => { count(chunk); if (!stopped) stdout += chunk.toString(); });
      child.stderr.on("data", (chunk: Buffer) => { count(chunk); if (!stopped) stderr += chunk.toString(); });
      child.on("error", () => { stopped ??= "Could not start adb."; });
      child.once("close", code => {
        clearTimeout(timer);
        job.stopInstall = undefined;
        const output = stdout.split(/\r?\n/);
        const success = output.includes("Success");
        if (outcomeUnknown) resolve({ state: "outcome-unknown" });
        else if (!stopped && code === 0 && success) resolve({ state: "installed" });
        else if (!stopped && !allowReplacement && code !== null && code !== 0 && !success &&
            (output.some(isAlreadyInstalled) || stderr.split(/\r?\n/).some(isAlreadyInstalled))) resolve({ state: "replacement-required" });
        else resolve({ state: "failed", message: stopped ?? (allowReplacement ? "adb could not install the APK." : "adb could not install the APK without replacing an existing app.") });
      });
    });
  }
}
