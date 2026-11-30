import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, open, rm, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APK_CHUNK_BYTES, APK_MAX_BYTES, type ApkJobStatus } from "../shared/protocol";
import { SafeError, type Executor } from "./executor";

type DeviceUser = { file: string; serial: string; userId: number };
type TerminalStatus = Extract<ApkJobStatus, { state: "failed" }> | { state: "installed" };
type Job = {
  id: string;
  serial: string;
  userId: number;
  size: number;
  offset: number;
  signature: Buffer;
  phase: "preparing" | "uploading" | "installing" | "disposing";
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

function object(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw new SafeError("Invalid APK request.");
  return input as Record<string, unknown>;
}

function validUserId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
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
    resolveDeviceUser: (serial: unknown, expected?: number) => Promise<DeviceUser>;
    onInstalled: () => void;
    uploadTtlMs?: number;
    installTimeoutMs?: number;
    terminalTtlMs?: number;
    removeTemporaryDirectory?: (directory: string) => Promise<void>;
  }) {}

  async target(serial: unknown): Promise<{ userId: number }> {
    if (this.closed) throw new SafeError("The APK installer is unavailable.");
    const { userId } = await this.resolveTarget(serial);
    return { userId };
  }

  async start(input: unknown): Promise<{ id: string }> {
    const { serial, userId, size } = object(input);
    if (typeof serial !== "string" || !validUserId(userId)) throw new SafeError("Invalid APK installation target.");
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < zipSignature.length || size > APK_MAX_BYTES) {
      throw new SafeError("Invalid APK size.");
    }
    if (this.closed) throw new SafeError("The APK installer is unavailable.");
    if (this.active) throw new SafeError("An APK upload or install is already in progress.");

    const job: Job = { id: randomUUID(), serial, userId, size, offset: 0, signature: Buffer.alloc(zipSignature.length), phase: "preparing" };
    this.active = job;
    const setup = this.prepare(job);
    job.pending = setup;
    try {
      await setup;
      job.pending = undefined;
      return { id: job.id };
    } catch (error) {
      await this.dispose(job);
      throw error instanceof SafeError ? error : new SafeError("Could not prepare the APK upload.");
    }
  }

  private async resolveTarget(serial: unknown, expected?: number): Promise<DeviceUser> {
    const target = await this.options.resolveDeviceUser(serial, expected);
    if (target.serial !== serial || !validUserId(target.userId) || (expected !== undefined && target.userId !== expected)) {
      throw new SafeError("The APK installation target has changed.");
    }
    return target;
  }

  private async prepare(job: Job): Promise<void> {
    await this.resolveTarget(job.serial, job.userId);
    if (this.closed) throw new SafeError("The APK installer is unavailable.");
    job.directory = await mkdtemp(join(tmpdir(), "adb-hub-apk-"));
    job.path = join(job.directory, `${job.id}.apk`);
    job.handle = await open(job.path, "wx", 0o600);
    if (this.closed) throw new SafeError("The APK installer is unavailable.");
    job.phase = "uploading";
    job.timer = setTimeout(() => { void this.dispose(job).catch(() => {}); }, this.options.uploadTtlMs ?? 10 * 60_000);
    job.timer.unref();
  }

  async chunk(input: unknown): Promise<{ offset: number }> {
    const { id, offset, base64 } = object(input);
    const job = this.getUpload(id);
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

  commit(id: unknown): { state: "installing" } {
    const job = this.getUpload(id);
    if (job.pending || job.offset !== job.size) throw new SafeError("The APK upload is incomplete.");
    if (!job.signature.equals(zipSignature)) throw new SafeError("The upload does not have an APK ZIP signature.");

    job.phase = "installing";
    clearTimeout(job.timer);
    const install = this.install(job);
    job.pending = install;
    void install.then(status => {
      if (!this.closed) this.remember(job.id, status);
      return this.dispose(job);
    }).catch(() => {});
    return { state: "installing" };
  }

  status(id: unknown): ApkJobStatus {
    if (typeof id === "string" && this.active?.id === id) {
      const { phase } = this.active;
      if (phase === "uploading" || phase === "installing") return { state: phase };
    }
    if (this.terminal && this.terminal.id === id) return { ...this.terminal.status };
    throw new SafeError("The APK job is no longer available.");
  }

  async cancel(id: unknown): Promise<void> {
    await this.dispose(this.getUpload(id));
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

  private getUpload(id: unknown): Job {
    const job = this.active;
    if (typeof id !== "string" || !job || job.id !== id || job.phase !== "uploading") {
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

  private async install(job: Job): Promise<TerminalStatus> {
    if (!job.path) return { state: "failed", message: "The APK upload is no longer available." };
    let target: DeviceUser;
    try { target = await this.resolveTarget(job.serial, job.userId); }
    catch { return { state: "failed", message: "Could not verify the selected device and Android user for installation." }; }
    if (this.closed) return { state: "failed", message: "The APK installer is unavailable." };

    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.options.executor(target.file, ["-s", job.serial, "install", "--no-incremental", "-R", "--user", String(job.userId), job.path]);
    } catch { return { state: "failed", message: "Could not start adb." }; }

    return new Promise(resolve => {
      let stdout = "", bytes = 0, stopped: string | undefined;
      const stop = (message: string) => {
        if (stopped) return;
        stopped = message;
        child.kill("SIGKILL");
      };
      job.stopInstall = () => stop("The APK installer is unavailable.");
      const timer = setTimeout(() => stop("adb install timed out; check the device for the result."), this.options.installTimeoutMs ?? 120_000);
      const count = (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxInstallOutputBytes) stop("The adb install response exceeds the size limit.");
      };
      child.stdout.on("data", (chunk: Buffer) => { count(chunk); if (!stopped) stdout += chunk.toString(); });
      child.stderr.on("data", count);
      child.on("error", () => { stopped ??= "Could not start adb."; });
      child.once("close", code => {
        clearTimeout(timer);
        job.stopInstall = undefined;
        if (!stopped && code === 0 && stdout.split(/\r?\n/).includes("Success")) resolve({ state: "installed" });
        else resolve({ state: "failed", message: stopped ?? "adb could not install the APK without replacing an existing app." });
      });
    });
  }
}
