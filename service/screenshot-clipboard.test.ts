import { describe, expect, test } from "bun:test";
import { readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { SCREENSHOT_MAX_BYTES } from "../shared/protocol";
import { ScreenshotClipboard } from "./screenshot-clipboard";

const FIRST_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf2sAAAAASUVORK5CYII=";
const SECOND_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=";

describe("ScreenshotClipboard", () => {
  test("копирует только выбранный снимок через фиксированный osascript и удаляет временную папку", async () => {
    let path = "";
    const clipboard = new ScreenshotClipboard({
      platform: "darwin",
      executableAvailable: file => file === "/usr/bin/osascript",
      execute: async (file, args, options) => {
        expect(file).toBe("/usr/bin/osascript");
        expect(args).toHaveLength(5);
        expect(args.slice(0, 3)).toEqual(["-l", "JavaScript", "-e"]);
        expect(args[3]).toContain("dataWithContentsOfFile(argv[0])");
        expect(args[3]).toContain("$.NSPasteboardTypePNG");
        expect(options).toEqual({ shell: false, timeout: 8000, maxBuffer: 16 * 1024, killSignal: "SIGKILL" });
        path = args[4]!;
        expect(path.endsWith("/screenshot.png")).toBe(true);
        expect((await stat(dirname(path))).mode & 0o077).toBe(0);
        expect((await stat(path)).mode & 0o777).toBe(0o600);
        expect((await readFile(path)).toString("base64")).toBe(FIRST_PNG);
      },
    });
    try {
      const id = clipboard.remember(FIRST_PNG);
      expect(id).toMatch(/^[\da-f-]{36}$/);
      expect(path).toBe("");
      await clipboard.copy(id);
      await expect(stat(dirname(path))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      clipboard.dispose();
    }
  });

  test("отклоняет снимок вне macOS, без доступного osascript или при превышении лимита", async () => {
    const execute = async () => { throw new Error("Unexpected executor call"); };
    const linux = new ScreenshotClipboard({ platform: "linux", executableAvailable: () => true, execute });
    const missing = new ScreenshotClipboard({ platform: "darwin", executableAvailable: () => false, execute });
    const supported = new ScreenshotClipboard({ platform: "darwin", executableAvailable: () => true, execute });
    const oversized = "A".repeat(4 * Math.ceil((SCREENSHOT_MAX_BYTES + 1) / 3));

    expect(linux.remember(FIRST_PNG)).toBeUndefined();
    expect(missing.remember(FIRST_PNG)).toBeUndefined();
    expect(supported.remember(oversized)).toBeUndefined();
    await expect(linux.copy("anything")).rejects.toThrow("unavailable on this system");
    await expect(missing.copy("anything")).rejects.toThrow("unavailable on this system");
  });

  test("отклоняет неизвестный ID, просроченный снимок и снимок после dispose", async () => {
    let now = 100;
    let calls = 0;
    const clipboard = new ScreenshotClipboard({
      platform: "darwin", executableAvailable: () => true, ttlMs: 25, now: () => now,
      execute: async () => { calls++; },
    });
    try {
      const id = clipboard.remember(FIRST_PNG);
      expect(id).toBeDefined();
      await expect(clipboard.copy({ id })).rejects.toThrow("no longer available");
      now += 25;
      await expect(clipboard.copy(id)).rejects.toThrow("no longer available");

      const next = clipboard.remember(SECOND_PNG);
      expect(next).toBeDefined();
      now += 30;
      await new Promise(resolve => setTimeout(resolve, 45));
      now -= 30;
      await expect(clipboard.copy(next)).rejects.toThrow("no longer available");

      const last = clipboard.remember(FIRST_PNG);
      expect(last).toBeDefined();
      clipboard.dispose();
      await expect(clipboard.copy(last)).rejects.toThrow("no longer available");
      expect(calls).toBe(0);
    } finally {
      clipboard.dispose();
    }
  });

  test("не подменяет снимок, если новый зарегистрирован во время копирования", async () => {
    const copied: string[] = [];
    const clipboard = new ScreenshotClipboard({
      platform: "darwin", executableAvailable: () => true,
      execute: async (_file, args) => { copied.push((await readFile(args[4]!)).toString("base64")); },
    });
    try {
      const id = clipboard.remember(FIRST_PNG);
      const pending = clipboard.copy(id);
      const next = clipboard.remember(SECOND_PNG);
      expect(next).not.toBe(id);
      await pending;
      await expect(clipboard.copy(id)).rejects.toThrow("no longer available");
      await clipboard.copy(next);
      expect(copied).toEqual([FIRST_PNG, SECOND_PNG]);
    } finally {
      clipboard.dispose();
    }
  });

  test("удаляет файл после сбоя osascript и не раскрывает его вывод или путь", async () => {
    let path = "";
    const clipboard = new ScreenshotClipboard({
      platform: "darwin", executableAvailable: () => true,
      execute: async (_file, args) => {
        path = args[4]!;
        throw new Error(`private output: ${path}`);
      },
    });
    try {
      await expect(clipboard.copy(clipboard.remember(FIRST_PNG))).rejects.toThrow(/^Failed to copy PNG to the clipboard\.$/);
      expect(path).not.toBe("");
      await expect(stat(dirname(path))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      clipboard.dispose();
    }
  });
});
