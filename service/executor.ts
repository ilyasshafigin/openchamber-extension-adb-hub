import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export type Executor = (file: string, args: string[]) => ChildProcessWithoutNullStreams;
export const realExecutor: Executor = (file, args) =>
  spawn(file, args, { shell: false, stdio: "pipe", windowsHide: true });

export class SafeError extends Error {}
export class AdbUnavailable extends SafeError {}
export class AdbTimeout extends SafeError {}
class MissingAdb extends Error {}
type WifiInput = { code: string | undefined };

export class Commands {
  private children = new Set<ChildProcessWithoutNullStreams>();
  private executable = "adb";
  constructor(private execute: Executor, private timeoutMs = 8000) {}

  private async runFile(file: string, args: string[], wifi?: WifiInput, waitForClose = false): Promise<string> {
    let child: ChildProcessWithoutNullStreams;
    try { child = this.execute(file, args); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new MissingAdb();
      throw new SafeError("Could not start adb.");
    }
    this.children.add(child);
    return new Promise((resolve, reject) => {
      let stdout = "", stderr = "", bytes = 0, settled = false, stdinFailed = false, closed = false;
      let pendingError: Error | undefined;
      const finish = (error?: Error) => {
        if (settled) return;
        // A protected operation still owns the server reservation after kill/error until close.
        if (waitForClose && !closed) { pendingError ??= error; clearTimeout(timer); return; }
        settled = true; clearTimeout(timer); this.children.delete(child);
        if (error) reject(error); else resolve(stdout);
      };
      const stop = (error: Error) => {
        if (waitForClose) {
          if (pendingError) return;
          finish(error);
          child.kill("SIGKILL");
        } else { child.kill("SIGKILL"); finish(error); }
      };
      const timer = setTimeout(() => stop(wifi
        ? new AdbTimeout("The adb command timed out.")
        : new SafeError("The adb command timed out.")), this.timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 1_000_000) stop(new SafeError("The adb response exceeds the size limit."));
        else stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-8192); });
      child.on("error", (error: NodeJS.ErrnoException) => finish(error.code === "ENOENT" ? new MissingAdb() : new SafeError("Could not start adb.")));
      child.once("close", code => {
        closed = true;
        if (pendingError) { finish(pendingError); return; }
        if (wifi && /(?:^|\n)\s*(?:adb:\s*)?(?:unknown|unrecognized) command\b/i.test(stdout + "\n" + stderr)) {
          finish(new AdbUnavailable("This version of adb does not support the Wi-Fi command."));
        } else if (stdinFailed || code !== 0 || /(?:^|\n)\s*(?:error\b|exception\b|security\s*exception\b|failure\b|unable to |activity not started|no activity found)/i.test(stdout + "\n" + stderr)) {
          finish(new SafeError("The adb command failed."));
        } else finish();
      });
      if (wifi?.code !== undefined) {
        // adb pair reads one line from stdin. Keep the error handler installed through process exit.
        if (child.stdin) {
          child.stdin.on("error", () => { stdinFailed = true; });
          try { child.stdin.end(`${wifi.code}\n`); }
          catch { stdinFailed = true; }
        } else stdinFailed = true;
      }
    });
  }

  async run(args: string[], file?: string, waitForClose = false): Promise<string> {
    if (file === undefined) return (await this.runSelected(args, undefined, waitForClose)).output;
    try { return await this.runFile(file, args, undefined, waitForClose); } catch (error) {
      if (!(error instanceof MissingAdb)) throw error;
      throw new SafeError("Could not find adb.");
    }
  }

  async runWifi(command: "pair" | "connect", address: string, code?: string): Promise<string> {
    return (await this.runSelected([command, address], { code })).output;
  }

  async runSelected(args: string[], wifi?: WifiInput, waitForClose = false): Promise<{ file: string; output: string }> {
    const file = this.executable;
    try { return { file, output: await this.runFile(file, args, wifi, waitForClose) }; } catch (error) {
      if (!(error instanceof MissingAdb)) throw error;
      const roots = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, join(homedir(), "Library", "Android", "sdk")];
      for (const root of roots) {
        if (!root || !isAbsolute(root) || /[\x00-\x1f\x7f]/.test(root)) continue;
        const candidate = join(root, "platform-tools", "adb");
        try { const output = await this.runFile(candidate, args, wifi, waitForClose); this.executable = candidate; return { file: candidate, output }; }
        catch (next) { if (!(next instanceof MissingAdb)) throw next; }
      }
      if (wifi) throw new AdbUnavailable("Could not find adb.");
      throw new SafeError("Could not find adb.");
    }
  }

  shutdown() { for (const child of this.children) child.kill("SIGKILL"); }
}
