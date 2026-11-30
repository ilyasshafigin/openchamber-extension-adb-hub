import { describe, expect, test } from "bun:test";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { SCREENSHOT_MAX_BYTES } from "../shared/protocol";
import type { Executor } from "./executor";
import { captureScreenshot } from "./screenshot";

const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000049454e44ae426082", "hex");

function fake() {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams & { stdout: PassThrough; stderr: PassThrough };
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  const signals: (string | number)[] = [];
  child.kill = signal => { signals.push(signal ?? "SIGTERM"); return true; };
  const calls: { file: string; args: string[] }[] = [];
  const executor: Executor = (file, args) => { calls.push({ file, args }); return child; };
  return { child, signals, calls, executor };
}

describe("captureScreenshot", () => {
  test("использует закреплённый adb и сохраняет двоичные данные", async () => {
    const f = fake();
    const result = captureScreenshot(f.executor, "/sdk/adb", "SERIAL");
    f.child.stdout.write(png.subarray(0, 9)); f.child.stdout.write(png.subarray(9));
    f.child.stderr.write("private stderr"); f.child.emit("close", 0);
    expect(await result).toEqual({ pngBase64: png.toString("base64") });
    expect(f.calls).toEqual([{ file: "/sdk/adb", args: ["-s", "SERIAL", "exec-out", "screencap", "-p"] }]);
  });

  test("отклоняет повреждённые сигнатуру, IHDR, размеры и IEND", async () => {
    const variants = [Buffer.alloc(0), Buffer.from(png), Buffer.from(png), Buffer.from(png), Buffer.from(png)];
    variants[1]![0] = 0; variants[2]!.writeUInt32BE(12, 8); variants[3]!.writeUInt32BE(0, 16); variants[4]![png.length - 8] = 0;
    for (const bytes of variants) {
      const f = fake(); const result = captureScreenshot(f.executor, "adb", "SERIAL");
      f.child.stdout.write(bytes); f.child.emit("close", 0);
      await expect(result).rejects.toThrow("invalid");
    }
  });

  test("останавливает процесс при превышении лимита", async () => {
    const f = fake(); const result = captureScreenshot(f.executor, "adb", "SERIAL");
    f.child.stdout.write(Buffer.alloc(SCREENSHOT_MAX_BYTES + 1));
    await expect(result).rejects.toThrow("size limit");
    expect(f.signals).toEqual(["SIGKILL"]);
  });

  test("не раскрывает вывод при ошибке процесса или запуска", async () => {
    const f = fake(); const result = captureScreenshot(f.executor, "adb", "SERIAL");
    f.child.stdout.write("private stdout"); f.child.stderr.write("private stderr"); f.child.emit("close", 1);
    await expect(result).rejects.toThrow("The adb screenshot failed.");
    expect(f.signals).toEqual(["SIGKILL"]);
    await expect(captureScreenshot(() => { throw new Error("private path"); }, "adb", "SERIAL")).rejects.toThrow("Could not start adb.");
  });
});
