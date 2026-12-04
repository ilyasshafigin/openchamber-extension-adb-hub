import { afterEach, expect, test } from "bun:test";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { Executor } from "./executor";
import { createAdbHubServer } from "./server";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map(close => close())); });

function fake(options: { fail?: string; hold?: string; missingAdb?: boolean } = {}) {
  const calls: { file: string; args: string[] }[] = [];
  let release: (() => void) | undefined;
  const executor: Executor = (file, args) => {
    calls.push({ file, args });
    if (options.missingAdb && file === "adb") throw Object.assign(new Error("private"), { code: "ENOENT" });
    const child = new EventEmitter() as ChildProcessWithoutNullStreams;
    const stdout = new PassThrough(), stderr = new PassThrough();
    child.stdout = stdout; child.stderr = stderr; child.stdin = new PassThrough();
    child.kill = () => true;
    const close = () => {
      if (args[0] === "kill-server") stderr.write("cannot connect to daemon at tcp:5037: Connection refused\n");
      stdout.end(); stderr.end(); child.emit("close", args[0] === options.fail ? 1 : 0);
    };
    if (args[0] === options.hold) release = close; else queueMicrotask(close);
    return child;
  };
  return { executor, calls, release: () => release?.() };
}

async function serve(executor: Executor) {
  const service = createAdbHubServer({ token: "secret", executor, emit: async () => {} });
  const port = await service.listen(); cleanups.push(service.close);
  return (path: string, body: unknown = {}, token = "secret") => fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  });
}

test("authenticated fixed recovery routes reject extra fields and run global commands", async () => {
  const adb = fake({ missingAdb: true }); const post = await serve(adb.executor);
  expect((await post("/adb/restart-server", {}, "wrong")).status).toBe(401);
  expect((await post("/adb/restart-server", { serial: "phone" })).status).toBe(400);
  expect(adb.calls).toEqual([]);
  expect((await post("/adb/restart-server")).status).toBe(200);
  expect(adb.calls.map(call => call.args)).toEqual([["kill-server"], ["kill-server"], ["start-server"]]);
  expect(adb.calls[1]!.file).toBe(adb.calls[2]!.file);
  expect((await post("/adb/reconnect-offline")).status).toBe(200);
  expect(adb.calls.at(-1)!.args).toEqual(["reconnect", "offline"]);
});

test("restart failures identify the stage and never expose executor output", async () => {
  for (const [stage, message] of [["kill-server", "Could not stop the ADB server."], ["start-server", "ADB server stopped, but could not be started."]] as const) {
    const adb = fake({ fail: stage }); const post = await serve(adb.executor);
    const response = await post("/adb/restart-server");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ message });
    expect(adb.calls.map(call => call.args[0])).toEqual(stage === "kill-server" ? ["kill-server"] : ["kill-server", "start-server"]);
  }
});

test("concurrent recovery is rejected", async () => {
  const adb = fake({ hold: "kill-server" }); const post = await serve(adb.executor);
  const first = post("/adb/restart-server");
  while (!adb.calls.length) await Bun.sleep(1);
  expect((await post("/adb/reconnect-offline")).status).toBe(400);
  adb.release();
  expect((await first).status).toBe(200);
  expect(adb.calls.map(call => call.args[0])).toEqual(["kill-server", "start-server"]);
});
