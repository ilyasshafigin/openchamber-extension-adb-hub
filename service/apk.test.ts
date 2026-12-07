import { describe, expect, test } from "bun:test";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFile, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute } from "node:path";
import { PassThrough } from "node:stream";
import { APK_CHUNK_BYTES, APK_MAX_BYTES, TRANSPORT_TARGET_CHANGED, type TransportSnapshot } from "../shared/protocol";
import { ApkInstaller } from "./apk";
import { SafeError } from "./executor";

const fixture = Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
const serial = "device-1";
const userId = 10;
const snapshot = { userId, transportId: "7", generation: "123e4567-e89b-42d3-a456-426614174000" };

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  kills: string[] = [];

  kill(signal: string) { this.kills.push(signal); this.emit("close", null); }
  close(code: number, stdout: string, stderr = "") {
    this.stdout.write(stdout);
    this.stderr.write(stderr);
    this.emit("close", code);
  }
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}

function harness(overrides: Partial<ConstructorParameters<typeof ApkInstaller>[0]> = {}) {
  const children: { file: string; args: string[]; child: FakeChild }[] = [];
  const checks: [unknown, TransportSnapshot | undefined, boolean | undefined][] = [];
  const current = { serial, ...snapshot, file: "first-adb", gate: undefined as Promise<void> | undefined, installed: 0 };
  const installer = new ApkInstaller({
    executor(file, args) {
      const child = new FakeChild();
      children.push({ file, args, child });
      return child as unknown as ChildProcessWithoutNullStreams;
    },
    transport: {
      async transportTarget(value, expected, waitForClose) {
        checks.push([value, expected, waitForClose]);
        await current.gate;
        const { userId, transportId, generation, file } = current;
        if (value !== current.serial || (expected && (userId !== expected.userId || transportId !== expected.transportId))) {
          throw new SafeError(TRANSPORT_TARGET_CHANGED);
        }
        return { file, snapshot: { userId, transportId, generation } };
      },
      assertTransportGeneration(generation) {
        if (generation !== current.generation) throw new SafeError(TRANSPORT_TARGET_CHANGED);
      },
      reserveProtectedOperation: () => () => {},
    },
    onInstalled() { current.installed++; },
    ...overrides,
  });
  const start = (size = fixture.length) => installer.start({ serial, snapshot, size });
  const chunk = (id: string, offset: number, data = fixture) => installer.chunk({ id, offset, base64: data.toString("base64") });
  const upload = async () => { const { id } = await start(); await chunk(id, 0); return id; };
  return { installer, children, checks, current, start, chunk, upload };
}

async function until<T>(next: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const value = await next();
    if (value !== undefined) return value;
    await Bun.sleep(2);
  }
  throw new Error("Не дождались ожидаемого состояния");
}

function terminal(installer: ApkInstaller, id: string): Promise<ReturnType<ApkInstaller["status"]>> {
  return until(() => {
    const status = installer.status(id);
    return status.state === "installed" || status.state === "failed" || status.state === "outcome-unknown" ? status : undefined;
  });
}

function whenReady(start: () => Promise<{ id: string }>): Promise<{ id: string }> {
  return until(async () => {
    try { return await start(); }
    catch (error) {
      if (!(error instanceof Error) || error.message !== "An APK upload or install is already in progress.") throw error;
    }
  });
}

describe("Установка APK", () => {
  test("проверяет подтверждённую цель повторно и запускает установку один раз без замены", async () => {
    const { installer, checks, children, current, start, chunk } = harness();
    try {
      expect(await installer.target(serial)).toEqual(snapshot);
      const { id } = await start();
      expect(installer.status(id)).toEqual({ state: "uploading" });
      expect(await chunk(id, 0, fixture.subarray(0, 2))).toEqual({ offset: 2 });
      expect(await chunk(id, 2, fixture.subarray(2))).toEqual({ offset: fixture.length });
      current.file = "verified-adb";
      expect(installer.commit(id)).toEqual({ state: "installing" });
      expect(() => installer.commit(id)).toThrow();
      await expect(installer.cancel(id)).rejects.toThrow();
      await expect(start()).rejects.toThrow();

      const { file, args, child } = await until(() => children[0]);
      const path = args.at(-1)!;
      expect(isAbsolute(path)).toBe(true);
      expect(basename(path)).toBe(`${id}.apk`);
      expect(file).toBe("verified-adb");
      expect(args).toEqual(["-t", snapshot.transportId, "install", "--no-incremental", "-R", "--user", String(userId), path]);
      expect(checks).toEqual([[serial, undefined, undefined], [serial, snapshot, undefined], [serial, snapshot, true]]);
      expect(await readFile(path)).toEqual(fixture);
      if (process.platform !== "win32") {
        expect((await stat(dirname(path))).mode & 0o777).toBe(0o700);
        expect((await stat(path)).mode & 0o777).toBe(0o600);
      }
      child.stdout.write("Performing Streamed Install\nSuc");
      child.close(0, "cess\r\n");
      expect(await terminal(installer, id)).toEqual({ state: "installed" });
      expect(current.installed).toBe(1);
      expect(children).toHaveLength(1);
      const next = await whenReady(start);
      await expect(stat(dirname(path))).rejects.toMatchObject({ code: "ENOENT" });
      expect(installer.status(id)).toEqual({ state: "installed" });
      expect(installer.status(next.id)).toEqual({ state: "uploading" });
      expect(() => installer.commit(id)).toThrow();
    } finally { await installer.shutdown(); }
  });

  test("сохраняет результат и удерживает слот, пока повторное удаление APK не завершится", async () => {
    const retry = deferred();
    let attempts = 0;
    const { installer, children, current, start, upload } = harness({
      async removeTemporaryDirectory(directory) {
        if (++attempts === 1) throw new Error("Временная ошибка удаления");
        await retry.promise;
        await rm(directory, { recursive: true, force: true });
      },
    });
    try {
      const id = await upload();
      installer.commit(id);
      const { child, args } = await until(() => children[0]);
      const path = args.at(-1)!;
      child.close(0, "Success\n");
      await until(() => attempts === 2 ? true : undefined);
      expect(installer.status(id)).toEqual({ state: "installed" });
      expect(current.installed).toBe(1);
      expect(await readFile(path)).toEqual(fixture);
      await expect(start()).rejects.toThrow("already in progress");
      expect(() => installer.commit(id)).toThrow();
      retry.resolve();
      const next = await whenReady(start);
      await expect(stat(dirname(path))).rejects.toMatchObject({ code: "ENOENT" });
      expect(installer.status(id)).toEqual({ state: "installed" });
      expect(installer.status(next.id)).toEqual({ state: "uploading" });
      expect(current.installed).toBe(1);
      expect(children).toHaveLength(1);
    } finally { retry.resolve(); await installer.shutdown(); }
  });

  test("при остановке ждёт ограниченные попытки удаления и возвращает безопасную ошибку", async () => {
    let attempts = 0;
    let allowCleanup = false;
    const { installer, children, current, start, upload } = harness({
      async removeTemporaryDirectory(directory) {
        attempts++;
        if (!allowCleanup) throw new Error(`Не удалось удалить ${directory}`);
        await rm(directory, { recursive: true, force: true });
      },
    });
    try {
      const id = await upload();
      installer.commit(id);
      const { child, args } = await until(() => children[0]);
      child.close(0, "Success\n");
      await until(() => attempts > 0 ? true : undefined);
      expect(installer.status(id)).toEqual({ state: "installed" });
      await expect(installer.shutdown()).rejects.toThrow("Could not clean up the temporary APK.");
      expect(attempts).toBe(3);
      expect(() => installer.status(id)).toThrow();
      await expect(start()).rejects.toThrow("installer is unavailable");
      expect(current.installed).toBe(1);
      expect(children).toHaveLength(1);
      allowCleanup = true;
      await installer.shutdown();
      await expect(stat(dirname(args.at(-1)!))).rejects.toMatchObject({ code: "ENOENT" });
    } finally { allowCleanup = true; await installer.shutdown(); }
  });

  test("отвергает неверные размеры, смещения, повтор порции и неканонический base64", async () => {
    const { installer, children, start, chunk } = harness();
    try {
      for (const size of [0, -1, 3.5, APK_MAX_BYTES + 1, "7"]) {
        await expect(installer.start({ serial, snapshot, size })).rejects.toThrow();
      }
      await expect(installer.start(null)).rejects.toThrow();
      await expect(installer.start({ serial, snapshot: { ...snapshot, userId: "10" }, size: fixture.length })).rejects.toThrow();
      const { id } = await start();
      expect(() => installer.commit(id)).toThrow();
      for (const base64 of [null, "", "QQ", "Q R==", "QR==", "_w==", "QQ==\n", Buffer.alloc(APK_CHUNK_BYTES + 1).toString("base64")]) {
        await expect(installer.chunk({ id, offset: 0, base64 })).rejects.toThrow();
      }
      await expect(chunk(id, 1)).rejects.toThrow();
      await expect(chunk(id, 0, Buffer.alloc(fixture.length + 1))).rejects.toThrow();
      const write = chunk(id, 0);
      await expect(chunk(id, 0)).rejects.toThrow();
      expect(await write).toEqual({ offset: fixture.length });
      await expect(chunk(id, 0)).rejects.toThrow();
      await installer.cancel(id);
      expect(() => installer.status(id)).toThrow();
      expect(() => installer.commit(id)).toThrow();
      expect(children).toHaveLength(0);
      const max = await start(APK_MAX_BYTES);
      expect(await chunk(max.id, 0, Buffer.alloc(APK_CHUNK_BYTES))).toEqual({ offset: APK_CHUNK_BYTES });
    } finally { await installer.shutdown(); }
  });

  test("не запускает adb при неверной сигнатуре, смене serial или Android user", async () => {
    const { installer, checks, children, current, start, chunk } = harness();
    try {
      const invalid = await start(4);
      await chunk(invalid.id, 0, Buffer.from("nope"));
      expect(() => installer.commit(invalid.id)).toThrow("APK ZIP signature");
      await installer.cancel(invalid.id);
      for (const change of [{ userId: 11 }, { serial: "device-2" }, { transportId: "8" }]) {
        Object.assign(current, { serial, ...snapshot });
        const { id } = await whenReady(start);
        await chunk(id, 0);
        Object.assign(current, change);
        expect(installer.commit(id)).toEqual({ state: "installing" });
        expect((await terminal(installer, id)).state).toBe("failed");
        expect(checks.at(-1)).toEqual([serial, snapshot, true]);
      }
      expect(children).toHaveLength(0);
      expect(current.installed).toBe(0);
    } finally { await installer.shutdown(); }
  });

  test("не считает успехом иной вывод или ненулевой код и не раскрывает ответ adb", async () => {
    const { installer, children, current, start, chunk } = harness();
    try {
      const results = [[0, "Not Success\n"], [0, "Success\rnot a new line"], [1, "Success\n"]] as const;
      for (const [index, [code, stdout]] of results.entries()) {
        const { id } = await whenReady(start);
        await chunk(id, 0);
        installer.commit(id);
        const { child } = await until(() => children[index]);
        child.close(code, stdout, "private path and raw diagnostics");
        const status = await terminal(installer, id);
        expect(status.state).toBe("failed");
        expect(JSON.stringify(status)).not.toContain("private path");
      }
      expect(current.installed).toBe(0);
    } finally { await installer.shutdown(); }
  });

  test("по тайм-ауту останавливает процесс без повторной установки и удаляет файл", async () => {
    const { installer, children, current, upload } = harness({ installTimeoutMs: 30 });
    try {
      const id = await upload();
      installer.commit(id);
      const { child, args } = await until(() => children[0]);
      expect(await terminal(installer, id)).toEqual({ state: "outcome-unknown" });
      expect(child.kills).toEqual(["SIGKILL"]);
      expect(children).toHaveLength(1);
      expect(current.installed).toBe(0);
      await installer.shutdown();
      await expect(stat(dirname(args.at(-1)!))).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await installer.shutdown(); }
  });

  test("при превышении лимита вывода результат неизвестен, слот освобождается без повтора", async () => {
    const { installer, children, current, upload, start } = harness();
    try {
      const id = await upload();
      installer.commit(id);
      const { child, args } = await until(() => children[0]);
      child.stderr.write(Buffer.alloc(64 * 1024 + 1));
      expect(await terminal(installer, id)).toEqual({ state: "outcome-unknown" });
      expect(child.kills).toEqual(["SIGKILL"]);
      expect(current.installed).toBe(0);
      expect(() => installer.commit(id)).toThrow();
      await whenReady(start);
      await expect(stat(dirname(args.at(-1)!))).rejects.toMatchObject({ code: "ENOENT" });
      expect(children).toHaveLength(1);
    } finally { await installer.shutdown(); }
  });

  test("ошибка запуска adb остаётся подтверждённой ошибкой", async () => {
    const { installer, upload } = harness({ executor() { throw new Error("private executable path"); } });
    try {
      const id = await upload();
      installer.commit(id);
      expect(await terminal(installer, id)).toEqual({ state: "failed", message: "Could not start adb." });
    } finally { await installer.shutdown(); }
  });

  test("не принимает вторую загрузку при проверке цели и освобождает слот после истечения срока", async () => {
    const { installer, current, start } = harness({ uploadTtlMs: 50 });
    const gate = deferred();
    current.gate = gate.promise;
    try {
      const first = start();
      await expect(start()).rejects.toThrow();
      gate.resolve();
      const { id } = await first;
      await until(() => { try { installer.status(id); } catch { return true; } });
      expect(() => installer.commit(id)).toThrow();
      const next = await whenReady(start);
      expect(next.id).not.toBe(id);
    } finally { gate.resolve(); await installer.shutdown(); }
  });

  test("истечение срока результата не затрагивает новую загрузку", async () => {
    const { installer, children, upload, start, chunk } = harness({ terminalTtlMs: 50 });
    try {
      const finished = await upload();
      installer.commit(finished);
      const { child } = await until(() => children[0]);
      child.close(0, "Success\n");
      expect((await terminal(installer, finished)).state).toBe("installed");
      const { id } = await whenReady(start);
      await until(() => { try { installer.status(finished); } catch { return true; } });
      expect(installer.status(id)).toEqual({ state: "uploading" });
      expect(await chunk(id, 0)).toEqual({ offset: fixture.length });
    } finally { await installer.shutdown(); }
  });

  test("при остановке не начинает установку после завершения повторной проверки цели", async () => {
    const { installer, children, current, upload } = harness();
    const gate = deferred();
    try {
      const id = await upload();
      current.gate = gate.promise;
      installer.commit(id);
      const shutdown = installer.shutdown();
      gate.resolve();
      await shutdown;
      expect(children).toHaveLength(0);
      expect(() => installer.status(id)).toThrow();
      await expect(installer.start({ serial, snapshot, size: fixture.length })).rejects.toThrow();
    } finally { gate.resolve(); await installer.shutdown(); }
  });
});
