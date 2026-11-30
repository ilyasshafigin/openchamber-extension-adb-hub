import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export type Executor = (file: string, args: string[]) => ChildProcessWithoutNullStreams;
export const realExecutor: Executor = (file, args) =>
  spawn(file, args, { shell: false, stdio: "pipe", windowsHide: true });

export class SafeError extends Error {}
class MissingAdb extends Error {}

export class Commands {
  private children = new Set<ChildProcessWithoutNullStreams>();
  private executable = "adb";
  constructor(private execute: Executor, private timeoutMs = 8000) {}

  private async runFile(file: string, args: string[]): Promise<string> {
    let child: ChildProcessWithoutNullStreams;
    try { child = this.execute(file, args); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new MissingAdb();
      throw new SafeError("Could not start adb.");
    }
    this.children.add(child);
    return new Promise((resolve, reject) => {
      let stdout = "", stderr = "", bytes = 0, settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true; clearTimeout(timer); this.children.delete(child);
        if (error) reject(error); else resolve(stdout);
      };
      const stop = (error: Error) => { child.kill("SIGKILL"); finish(error); };
      const timer = setTimeout(() => stop(new SafeError("The adb command timed out.")), this.timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 1_000_000) stop(new SafeError("The adb response exceeds the size limit."));
        else stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-8192); });
      child.on("error", (error: NodeJS.ErrnoException) => finish(error.code === "ENOENT" ? new MissingAdb() : new SafeError("Could not start adb.")));
      child.once("close", code => {
        if (code !== 0 || /(?:^|\n)\s*(?:error\b|exception\b|security\s*exception\b|failure\b|unable to |activity not started|no activity found)/i.test(stdout + "\n" + stderr)) {
          finish(new SafeError("The adb command failed."));
        } else finish();
      });
    });
  }

  async run(args: string[], file?: string): Promise<string> {
    if (file === undefined) return (await this.runSelected(args)).output;
    try { return await this.runFile(file, args); } catch (error) {
      if (!(error instanceof MissingAdb)) throw error;
      throw new SafeError("Could not find adb.");
    }
  }

  async runSelected(args: string[]): Promise<{ file: string; output: string }> {
    const file = this.executable;
    try { return { file, output: await this.runFile(file, args) }; } catch (error) {
      if (!(error instanceof MissingAdb)) throw error;
      const roots = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, join(homedir(), "Library", "Android", "sdk")];
      for (const root of roots) {
        if (!root || !isAbsolute(root) || /[\x00-\x1f\x7f]/.test(root)) continue;
        const candidate = join(root, "platform-tools", "adb");
        try { const output = await this.runFile(candidate, args); this.executable = candidate; return { file: candidate, output }; }
        catch (next) { if (!(next instanceof MissingAdb)) throw next; }
      }
      throw new SafeError("Could not find adb.");
    }
  }

  shutdown() { for (const child of this.children) child.kill("SIGKILL"); }
}
