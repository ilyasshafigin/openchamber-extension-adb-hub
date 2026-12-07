import { afterEach, describe, expect, test } from "bun:test";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { Commands, type Executor } from "./executor";
import { createAdbHubServer } from "./server";

const pairAddress = "192.0.2.4:37115";
const connectAddress = "192.0.2.4:42109";
const ipv6 = "[2001:db8::1]:42109";
const code = "019238";
const guid = "adb-device123-QwERTy";
const token = "test-token";
let hub: ReturnType<typeof createAdbHubServer> | undefined;

afterEach(async () => {
  await hub?.close();
  hub = undefined;
});

type FakeCall = {
  file: string;
  args: string[];
  stdin: string[];
  finish: (stdout?: string, stderr?: string, status?: number | null) => void;
  kills: number;
};

function fakeExecutor(script: (call: FakeCall) => void, failStdin = false) {
  const calls: FakeCall[] = [];
  const executor: Executor = (file, args) => {
    const events = new EventEmitter();
    const stdout = new PassThrough(), stderr = new PassThrough();
    let closed = false;
    const call: FakeCall = {
      file, args, stdin: [], kills: 0,
      finish(output = "", errors = "", status = 0) {
        if (closed) return;
        closed = true;
        stdout.end(output); stderr.end(errors); events.emit("close", status);
      },
    };
    const stdin = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        call.stdin.push(chunk.toString());
        callback(failStdin ? Object.assign(new Error("private pipe failure"), { code: "EPIPE" }) : undefined);
      },
    });
    calls.push(call);
    setImmediate(() => { if (!closed) script(call); });
    return Object.assign(events, { stdin, stdout, stderr, kill() {
      call.kills++;
      setImmediate(() => call.finish("", "", null));
      return true;
    } }) as unknown as ChildProcessWithoutNullStreams;
  };
  return { calls, executor };
}

async function serve(executor: Executor) {
  hub = createAdbHubServer({ token, executor, emit: async () => {} });
  const port = await hub.listen();
  return (path: string, body?: unknown, bearer = token) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("ADB Wi-Fi HTTP routes", () => {
  test("requires a bearer token for both routes and rejects invalid input without spawning", async () => {
    const fake = fakeExecutor(call => call.finish());
    const request = await serve(fake.executor);
    for (const route of ["pair", "connect"]) {
      expect((await request(`/adb/wifi/${route}`, { address: pairAddress, code }, "wrong")).status).toBe(401);
    }
    for (const address of [undefined, null, 42, "phone.local:1234", "127.0.0.1", "127.0.0.01:5555", "999.0.0.1:5555",
      "127.0.0.1:0", "127.0.0.1:65536", "-P", `${pairAddress}\n`, "2001:db8::1:5555", "[::1]", "[::zzz]:5555", "[fe80::1%eth0]:5555"]) {
      expect((await request("/adb/wifi/connect", { address })).status).toBe(400);
      expect((await request("/adb/wifi/pair", { address, code })).status).toBe(400);
    }
    for (const invalidCode of [null, 123456, "12345", "1234567", " 123456", "123456\n", "１２３４５６"]) {
      expect((await request("/adb/wifi/pair", { address: pairAddress, code: invalidCode })).status).toBe(400);
    }
    expect(fake.calls).toEqual([]);
  });

  test("sends the pairing code only on stdin and returns the validated GUID", async () => {
    const fake = fakeExecutor(call => call.finish(`* daemon started successfully\nEnter pairing code: Successfully paired to ${pairAddress} [guid=${guid}]\r\n`));
    const request = await serve(fake.executor);
    const response = await request("/adb/wifi/pair", { address: pairAddress, code });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ guid });
    expect(fake.calls.map(({ args, stdin }) => ({ args, stdin }))).toEqual([{ args: ["pair", pairAddress], stdin: [`${code}\n`] }]);
  });

  test("returns TCP serials for both acknowledgements; devices report their own state", async () => {
    const fake = fakeExecutor(call => {
      if (call.args[0] === "devices") {
        call.finish(`List of devices attached\n${connectAddress} offline\n${ipv6} device model:Example_Device\n`);
      } else if (call.args[1] === connectAddress) call.finish(`connected to ${connectAddress}\n`);
      else call.finish(`already connected to ${ipv6}\n`);
    });
    const request = await serve(fake.executor);
    for (const [address, serial] of [[connectAddress, connectAddress], ["[2001:0DB8:0:0:0:0:0:1]:42109", ipv6]]) {
      const response = await request("/adb/wifi/connect", { address });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ serial });
    }
    expect(await (await request("/devices")).json()).toEqual({ devices: [
      { serial: connectAddress, label: connectAddress, state: "offline" },
      { serial: ipv6, label: "Example Device", state: "device" },
    ] });
    expect(fake.calls.map(({ args, stdin }) => ({ args, stdin }))).toEqual([
      { args: ["connect", connectAddress], stdin: [] },
      { args: ["connect", "[2001:0DB8:0:0:0:0:0:1]:42109"], stdin: [] },
      { args: ["devices", "-l"], stdin: [] },
    ]);
  });

  test("rejects exit-zero failures and malformed or mismatched acknowledgements without leaking output", async () => {
    let output = "";
    const fake = fakeExecutor(call => call.finish(output, "private stderr"));
    const request = await serve(fake.executor);
    for (output of [
      `Enter pairing code: Failed: private output ${code}\n`,
      `Successfully paired to 192.0.2.9:37115 [guid=${guid}]`,
      `Successfully paired to ${pairAddress} [guid=bad\u001bguid]`,
      `Successfully paired to ${pairAddress} [guid=${code}]`,
      `Successfully paired to ${pairAddress} [guid=]`,
    ]) {
      const response = await request("/adb/wifi/pair", { address: pairAddress, code });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ message: "Could not pair. Check the pairing address and code, and make sure both devices are on the same network." });
    }
    for (output of [
      `failed to authenticate to ${connectAddress}\n`,
      `failed to connect to ${connectAddress}: private output`,
      "connected to 192.0.2.9:42109",
      "connected to 192.0.2.4:0",
      `connected to ${connectAddress}\u001b`,
    ]) {
      const response = await request("/adb/wifi/connect", { address: connectAddress });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ message: "Could not connect. Check the connection address and make sure Wireless debugging is enabled and both devices are on the same network." });
    }
  });

  test("returns static guidance for old or missing adb", async () => {
    const fake = fakeExecutor(call => call.finish("", `adb: unknown command pair; private output ${code}`, 1));
    const request = await serve((file, args) => {
      if (args[0] === "connect") throw Object.assign(new Error("private path"), { code: "ENOENT" });
      return fake.executor(file, args);
    });
    for (const route of ["pair", "connect"]) {
      const response = await request(`/adb/wifi/${route}`, { address: pairAddress, code });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ message: "Install or update Android SDK Platform Tools on the OpenChamber host." });
    }
  });

  test("handles a failed stdin pipe without treating a success-looking reply as paired", async () => {
    const fake = fakeExecutor(call => call.finish(`Successfully paired to ${pairAddress} [guid=${guid}]`), true);
    const request = await serve(fake.executor);
    const response = await request("/adb/wifi/pair", { address: pairAddress, code });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ message: "Could not pair. Check the pairing address and code, and make sure both devices are on the same network." });
  });

  test("serializes Wi-Fi mutations with each other and recovery, but allows device reads during Wi-Fi", async () => {
    let pairing!: (call: FakeCall) => void, recovering!: (call: FakeCall) => void;
    const pairStarted = new Promise<FakeCall>(resolve => { pairing = resolve; });
    const recoveryStarted = new Promise<FakeCall>(resolve => { recovering = resolve; });
    const fake = fakeExecutor(call => {
      if (call.args[0] === "pair") pairing(call);
      else if (call.args[0] === "reconnect") recovering(call);
      else call.finish("List of devices attached\n");
    });
    const request = await serve(fake.executor);
    const pairResponse = request("/adb/wifi/pair", { address: pairAddress, code });
    const pairCall = await pairStarted;
    expect((await request("/adb/wifi/connect", { address: connectAddress })).status).toBe(400);
    expect((await request("/adb/restart-server", {})).status).toBe(400);
    expect((await request("/adb/reconnect-offline", {})).status).toBe(400);
    expect(await (await request("/devices")).json()).toEqual({ devices: [] });
    pairCall.finish("Failed: rejected pairing code");
    expect((await pairResponse).status).toBe(400);

    const recoveryResponse = request("/adb/reconnect-offline", {});
    const recoveryCall = await recoveryStarted;
    expect((await request("/adb/wifi/pair", { address: pairAddress, code })).status).toBe(400);
    expect((await request("/adb/wifi/connect", { address: connectAddress })).status).toBe(400);
    recoveryCall.finish();
    expect((await recoveryResponse).status).toBe(200);
    expect(fake.calls.map(call => call.args)).toEqual([["pair", pairAddress], ["devices", "-l"], ["reconnect", "offline"]]);
  });
});

test("times out a stalled pairing child and clears it from shutdown tracking", async () => {
  const fake = fakeExecutor(() => {});
  const commands = new Commands(fake.executor, 20);
  await expect(commands.runWifi("pair", pairAddress, code)).rejects.toThrow("The adb command timed out.");
  commands.shutdown();
  expect(fake.calls[0]?.kills).toBe(1);
});
