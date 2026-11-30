import { describe, expect, test } from "bun:test";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { parseAppDetails } from "./app-details";
import { Controller } from "./controller";
import type { Executor } from "./executor";

const dump = `Packages:
  Package [org.example.other] (aaa):
    versionCode=999 minSdk=1 targetSdk=2
    versionName=wrong
    User 0: installed=true
  Package [org.example] (abc):
    versionCode=123456789012345 minSdk=24 targetSdk=35
    versionName=1.2 beta
    activities:
      org.example/.MainActivity
    services:
      org.example/org.example.Service$Inner
    providers:
      org.example/.Provider
    User 0: installed=true
      versionName=nested
Other:
  activities:
    org.example/.Wrong
`;
const target = { serial: "SERIAL", packageName: "org.example" };

function fake(options: { first?: string; packages?: string; devices?: string } = {}) {
  const calls: { file: string; args: string[] }[] = [];
  const executor: Executor = (file, args) => {
    calls.push({ file, args });
    const child = new EventEmitter() as ChildProcessWithoutNullStreams;
    const stdout = new PassThrough(), stderr = new PassThrough();
    child.stdout = stdout; child.stderr = stderr; child.stdin = new PassThrough();
    child.kill = () => true;
    queueMicrotask(() => {
      const output = args[0] === "devices" ? options.devices ?? "List of devices attached\nSERIAL device\n" :
        args.includes("packages") ? options.packages ?? "package:org.example\n" :
        args.includes("--all-components") ? options.first ?? dump : dump;
      stdout.write(output); stdout.end(); stderr.end(); child.emit("close", 0);
    });
    return child;
  };
  return { controller: new Controller(executor), calls };
}

describe("app details", () => {
  test("reads only the exact package block and bounded component lists", () => {
    expect(parseAppDetails(dump, target.packageName, true)).toEqual({
      versionName: "1.2 beta", versionCode: "123456789012345", minSdk: 24, targetSdk: 35,
      components: { activities: ["org.example/.MainActivity"], services: ["org.example/org.example.Service$Inner"], receivers: [], providers: ["org.example/.Provider"] },
    });
    expect(parseAppDetails(dump.replace("    User 0: installed=true\n      versionName=nested", ""), target.packageName, true).components).toBeNull();
    expect(() => parseAppDetails(dump.replace("org.example/.Provider", "org.example.other/.Provider"), target.packageName, true)).toThrow();
    expect(() => parseAppDetails(dump, "org.example.missing", true)).toThrow();
  });

  test("pins the executable and checks the exact ready device and installed package", async () => {
    const { controller, calls } = fake();
    expect((await controller.appDetails(target)).versionCode).toBe("123456789012345");
    expect(calls.map(call => call.args)).toEqual([
      ["devices", "-l"], ["-s", "SERIAL", "shell", "pm", "list", "packages", "-3"],
      ["-s", "SERIAL", "shell", "dumpsys", "package", "--all-components", "org.example"],
    ]);
    expect(new Set(calls.map(call => call.file)).size).toBe(1);
    const absent = fake({ packages: "package:org.example.other\n" });
    await expect(absent.controller.appDetails(target)).rejects.toThrow();
    expect(absent.calls).toHaveLength(2);
    const offline = fake({ devices: "List of devices attached\nSERIAL offline\n" });
    await expect(offline.controller.appDetails(target)).rejects.toThrow();
    expect(offline.calls).toHaveLength(1);
  });

  test("falls back once only on an explicit unsupported option", async () => {
    const { controller, calls } = fake({ first: "Unknown argument: --all-components; use -h for help\n" });
    const result = await controller.appDetails(target);
    expect(result.versionName).toBe("1.2 beta");
    expect(result.components).toBeNull();
    expect(calls).toHaveLength(4);
    expect(calls[3]!.args).toEqual(["-s", "SERIAL", "shell", "dumpsys", "package", "org.example"]);
    const bad = fake({ first: "unrecognized dump" });
    await expect(bad.controller.appDetails(target)).rejects.toThrow();
    expect(bad.calls).toHaveLength(3);
  });
});
