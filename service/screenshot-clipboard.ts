import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCREENSHOT_MAX_BYTES } from "../shared/protocol";
import { SafeError } from "./executor";

const OSASCRIPT = "/usr/bin/osascript";
const COPY_TTL_MS = 5 * 60 * 1000;
const COPY_SCRIPT = `ObjC.import('AppKit');
ObjC.import('Foundation');
function run(argv) {
  const data = $.NSData.dataWithContentsOfFile(argv[0]);
  if (!data || data.isNil()) throw new Error('PNG data is unavailable');
  const pasteboard = $.NSPasteboard.generalPasteboard;
  pasteboard.clearContents;
  if (!pasteboard.setDataForType(data, $.NSPasteboardTypePNG)) throw new Error('PNG clipboard write failed');
}`;

interface NativeExecOptions {
  shell: false;
  timeout: number;
  maxBuffer: number;
  killSignal: "SIGKILL";
}

type NativeExecutor = (file: string, args: string[], options: NativeExecOptions) => Promise<void>;

interface ScreenshotClipboardOptions {
  platform?: string;
  executableAvailable?: (file: string) => boolean;
  execute?: NativeExecutor;
  now?: () => number;
  ttlMs?: number;
}

const executableAvailable = (file: string): boolean => {
  accessSync(file, constants.X_OK);
  return statSync(file).isFile();
};

const execute: NativeExecutor = (file, args, options) => new Promise((resolve, reject) => {
  execFile(file, args, options, error => {
    if (error) reject(error);
    else resolve();
  });
});

export class ScreenshotClipboard {
  private latest?: { id: string; pngBase64: string; expiresAt: number };
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: ScreenshotClipboardOptions = {}) {}

  remember(pngBase64: string): string | undefined {
    this.dispose();
    if (!this.isSupported()) return;
    // Сюда передаётся только проверенный PNG, закодированный в Base64 при захвате.
    if (!pngBase64.length || pngBase64.length > 4 * Math.ceil(SCREENSHOT_MAX_BYTES / 3) ||
        Buffer.byteLength(pngBase64, "base64") > SCREENSHOT_MAX_BYTES) return;

    const id = randomUUID();
    const ttlMs = this.options.ttlMs ?? COPY_TTL_MS;
    this.latest = { id, pngBase64, expiresAt: this.now() + ttlMs };
    this.timer = setTimeout(() => {
      if (this.latest?.id === id) this.dispose();
    }, ttlMs);
    this.timer.unref();
    return id;
  }

  async copy(id: unknown): Promise<void> {
    if (!this.isSupported()) throw new SafeError("Copying PNG to the clipboard is unavailable on this system.");
    const capture = this.latest;
    const expired = capture !== undefined && this.now() >= capture.expiresAt;
    if (expired) this.dispose();
    if (typeof id !== "string" || !capture || capture.id !== id || expired) {
      throw new SafeError("The screenshot is no longer available to copy.");
    }
    const pngBase64 = capture.pngBase64;

    try {
      const directory = await mkdtemp(join(tmpdir(), "adb-hub-screenshot-"));
      try {
        const path = join(directory, "screenshot.png");
        await writeFile(path, pngBase64, { encoding: "base64", mode: 0o600, flag: "wx" });
        await (this.options.execute ?? execute)(OSASCRIPT, ["-l", "JavaScript", "-e", COPY_SCRIPT, path], {
          shell: false, timeout: 8000, maxBuffer: 16 * 1024, killSignal: "SIGKILL",
        });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    } catch {
      throw new SafeError("Failed to copy PNG to the clipboard.");
    }
  }

  dispose(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.latest = undefined;
  }

  private isSupported(): boolean {
    if ((this.options.platform ?? process.platform) !== "darwin") return false;
    try { return (this.options.executableAvailable ?? executableAvailable)(OSASCRIPT); }
    catch { return false; }
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}
