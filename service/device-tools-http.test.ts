import { describe, expect, test } from "bun:test";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { APK_CHUNK_BYTES, PACKAGES_CHANGED } from "../shared/protocol";
import { createAdbHubServer } from "./server";

const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/JccAAAAASUVORK5CYII=";
const ready = "List of devices attached\nSERIAL device model:Pixel\n";

function child(output: string | Buffer, code = 0) {
  const proc = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: () => true,
  });
  queueMicrotask(() => { proc.stdout.end(output); proc.stderr.end(); proc.emit("close", code); });
  return proc as unknown as ChildProcessWithoutNullStreams;
}

describe("HTTP инструментов выбранного устройства", () => {
  test("изменение разрешения требует bearer и не подставляет другой Android user", async () => {
    const calls: string[][] = [];
    const hub = createAdbHubServer({
      token: "fake-token",
      executor: (_file, args) => {
        calls.push(args);
        if (args[0] === "devices") return child(ready);
        if (args[3] === "am") return child("10\n");
        if (args.slice(3, 5).join(" ") === "pm list") return child("package:org.example\n");
        if (args[3] === "dumpsys") return child([
          "Packages:", "  Package [org.example] (tag):", "    requested permissions:",
          "      android.permission.CAMERA", "    User 10: installed=true",
          "      runtime permissions:", "        android.permission.CAMERA: granted=false", "",
        ].join("\n"));
        if (args.slice(3, 5).join(" ") === "pm grant") return child("");
        return child("", 1);
      },
      emit: async () => {},
    });
    const port = await hub.listen();
    const change = (userId: number, authorized = true) => fetch(`http://127.0.0.1:${port}/permissions/change`, {
      method: "POST",
      headers: authorized ? { authorization: "Bearer fake-token" } : {},
      body: JSON.stringify({ serial: "SERIAL", packageName: "org.example", userId, permission: "android.permission.CAMERA", change: "grant" }),
    });
    try {
      expect((await change(10, false)).status).toBe(401);
      expect((await change(0)).status).toBe(400);
      expect(calls.some(args => args[3] === "dumpsys" || args[4] === "grant")).toBe(false);
      expect(await (await change(10)).json()).toEqual({ ok: true });
      expect(calls.at(-1)).toEqual(["-s", "SERIAL", "shell", "pm", "grant", "--user", "10", "org.example", "android.permission.CAMERA"]);
    } finally {
      await hub.close();
    }
  });

  test("снимок и загрузка привязаны к одному serial; лимит увеличен только для порций APK", async () => {
    const calls: string[][] = [];
    const events: string[] = [];
    const clipboardCalls: unknown[] = [];
    const copyId = "6425364f-a234-4f56-98b1-dcd33f1ff531";
    const hub = createAdbHubServer({
      token: "fake-token",
      executor: (_file, args) => {
        calls.push(args);
        if (args[0] === "devices") return child(ready);
        if (args[2] === "exec-out") return child(Buffer.from(pngBase64, "base64"));
        if (args[2] === "install") return child("Performing Streamed Install\nSuccess\n");
        if (args.slice(3).join(" ") === "am get-current-user") return child("10\n");
        return child("", 1);
      },
      emit: async topic => { events.push(topic); },
      screenshotClipboard: {
        remember: png => { clipboardCalls.push(png); return copyId; },
        copy: async id => { clipboardCalls.push(id); },
        dispose: () => {},
      },
    });
    const port = await hub.listen();
    const request = (path: string, body?: unknown, authorized = true) => fetch(`http://127.0.0.1:${port}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: authorized ? { authorization: "Bearer fake-token" } : {},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    try {
      expect((await request("/screenshot", { serial: "SERIAL" }, false)).status).toBe(401);
      expect((await request("/screenshot", { serial: "MISSING" })).status).toBe(400);
      expect(calls.filter(args => args[2] === "exec-out")).toEqual([]);
      expect(await (await request("/screenshot", { serial: "SERIAL" })).json()).toEqual({ pngBase64, copyId });
      expect(calls.at(-1)).toEqual(["-s", "SERIAL", "exec-out", "screencap", "-p"]);
      expect((await request("/screenshot/copy", { copyId }, false)).status).toBe(401);
      expect((await request("/screenshot/copy", { copyId, path: "untrusted.png" })).status).toBe(400);
      expect(clipboardCalls).toEqual([pngBase64]);
      expect(await (await request("/screenshot/copy", { copyId })).json()).toEqual({ ok: true });
      expect(clipboardCalls).toEqual([pngBase64, copyId]);

      const bytes = Buffer.alloc(APK_CHUNK_BYTES);
      bytes.set([0x50, 0x4b, 0x03, 0x04]);
      const base64 = bytes.toString("base64");
      expect((await request("/screenshot", { serial: "SERIAL", base64 })).status).toBe(413);
      expect(await (await request("/apk/target?serial=SERIAL")).json()).toEqual({ userId: 10 });
      const start = await request("/apk/start", { serial: "SERIAL", userId: 10, size: bytes.length });
      expect(start.status).toBe(200);
      const { id } = await start.json();
      expect(await (await request("/apk/chunk", { id, offset: 0, base64 })).json()).toEqual({ offset: bytes.length });
      expect(calls.some(args => args[2] === "install")).toBe(false);
      expect((await request("/apk/commit", { id })).status).toBe(200);
      let state = "";
      for (let i = 0; i < 50; i++) {
        ({ state } = await (await request(`/apk/status?id=${encodeURIComponent(id)}`)).json());
        if (state !== "installing") break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(state).toBe("installed");
      const installs = calls.filter(args => args[2] === "install");
      expect(installs.map(args => args.slice(0, -1))).toEqual([["-s", "SERIAL", "install", "--no-incremental", "-R", "--user", "10"]]);
      expect(events).toEqual([PACKAGES_CHANGED]);
    } finally {
      await hub.close();
    }
  });
});
