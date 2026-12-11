import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { SafeError, type Executor } from "./executor";

interface Owned {
  done: Promise<void>;
  terminating?: Promise<void>;
}

export class CaptureCommands {
  private owned = new Map<ChildProcessWithoutNullStreams, Owned>();
  constructor(private execute: Executor, private graceMs = 300) {}

  spawn(file: string, args: string[]) {
    let child: ChildProcessWithoutNullStreams;
    try { child = this.execute(file, args); }
    catch { throw new SafeError("Could not start adb."); }
    let finish!: () => void;
    this.owned.set(child, { done: new Promise<void>(resolve => { finish = resolve; }) });
    child.once("close", () => { this.owned.delete(child); finish(); });
    child.on("error", () => {});
    return child;
  }

  private terminate(child: ChildProcessWithoutNullStreams) {
    const item = this.owned.get(child);
    if (!item) return;
    return item.terminating ??= (async () => {
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), this.graceMs);
      try { await item.done; } finally { clearTimeout(timer); }
    })();
  }

  async stopAll() { await Promise.all([...this.owned.keys()].map(child => this.terminate(child))); }

  async simulatorPid(file: string, transportId: string): Promise<number> {
    const message = "Could not discover the simulator process. Use Android Simulator v0.42.0 or newer, then Stop and Start capture.";
    const child = this.spawn(file, ["-t", transportId, "jdwp"]);
    return new Promise((resolve, reject) => {
      let buffer = "", finished = false;
      const finish = (pid?: number) => {
        if (finished) return;
        finished = true; clearTimeout(timer);
        void Promise.resolve(this.terminate(child)).then(() => pid ? resolve(pid) : reject(new SafeError(message)));
      };
      const timer = setTimeout(() => finish(), 3000);
      child.stdout.setEncoding("utf8");
      child.stderr.resume();
      child.stdout.on("data", (chunk: string) => {
        if (finished) return;
        buffer += chunk;
        if (buffer.length > 4096) { finish(); return; }
        let newline: number;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline).replace(/\r$/, "");
          buffer = buffer.slice(newline + 1);
          const pid = Number(line);
          if (/^[1-9]\d{0,9}$/.test(line) && Number.isSafeInteger(pid) && pid <= 2147483647) { finish(pid); return; }
        }
      });
      child.once("error", () => finish());
      child.once("close", () => finish());
    });
  }

  async run(file: string, args: string[], timeoutMs = 8000): Promise<string> {
    const child = this.spawn(file, args);
    return new Promise((resolve, reject) => {
      let output = "", stderr = "", bytes = 0;
      let failure: string | undefined;
      const fail = (message: string) => {
        if (failure) return;
        failure = message;
        void this.terminate(child);
      };
      const timer = setTimeout(() => fail("The adb command timed out."), timeoutMs);
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (failure) return;
        bytes += chunk.length;
        if (bytes > 1_000_000) fail("The adb response exceeds the size limit.");
        else output += chunk;
      });
      child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4096); });
      child.once("error", () => fail("Could not start adb."));
      child.once("close", code => {
        clearTimeout(timer);
        if (failure) reject(new SafeError(failure));
        else if (code !== 0) reject(new SafeError(
          /unauthorized/i.test(stderr) ? "Device unauthorized. Confirm USB debugging on the device." :
          /offline/i.test(stderr) ? "Device is offline." :
          /not found|disconnected|no devices/i.test(stderr) ? "Device disconnected or unavailable." :
          "The adb command failed. Check the connection and permissions."));
        else resolve(output);
      });
    });
  }
}
