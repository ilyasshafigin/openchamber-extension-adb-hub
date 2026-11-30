import { SCREENSHOT_MAX_BYTES } from "../shared/protocol";
import { SafeError, type Executor } from "./executor";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SCREENSHOT_TIMEOUT_MS = 8000;

function isPng(data: Buffer): boolean {
  return data.length >= 45 && data.subarray(0, 8).equals(PNG_SIGNATURE) &&
    data.readUInt32BE(8) === 13 && data.subarray(12, 16).equals(Buffer.from("IHDR")) &&
    data.readUInt32BE(16) > 0 && data.readUInt32BE(20) > 0 &&
    data.readUInt32BE(data.length - 12) === 0 && data.subarray(data.length - 8, data.length - 4).equals(Buffer.from("IEND"));
}

export async function captureScreenshot(executor: Executor, file: string, serial: string): Promise<{ pngBase64: string }> {
  let child;
  try { child = executor(file, ["-s", serial, "exec-out", "screencap", "-p"]); }
  catch { throw new SafeError("Could not start adb."); }

  return new Promise((resolve, reject) => {
    let chunks: Buffer[] = [], bytes = 0, settled = false;
    const finish = (error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        chunks = [];
        try { child.kill("SIGKILL"); } catch { /* The process may already have exited. */ }
        reject(new SafeError(error));
        return;
      }
      const png = Buffer.concat(chunks, bytes);
      chunks = [];
      if (!isPng(png)) reject(new SafeError("The adb screenshot is invalid."));
      else resolve({ pngBase64: png.toString("base64") });
    };
    const timer = setTimeout(() => finish("The adb screenshot timed out."), SCREENSHOT_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > SCREENSHOT_MAX_BYTES) finish("The adb screenshot exceeds the size limit.");
      else chunks.push(chunk);
    });
    child.stdout.on("error", () => finish("Could not read the adb screenshot."));
    child.stderr.on("data", () => {});
    child.stderr.on("error", () => finish("Could not read the adb screenshot."));
    child.on("error", () => finish("Could not start adb."));
    child.once("close", code => finish(code === 0 ? undefined : "The adb screenshot failed."));
  });
}
