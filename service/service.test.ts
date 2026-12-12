import { afterEach, describe, expect, test } from "bun:test";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { TOPIC, type Batch, type CaptureIdentity, type Snapshot } from "../shared/logcat-protocol";
import { PACKAGES_CHANGED, PROJECT_APPS_CHANGED, SELECTION_CHANGED, TRANSPORT_BUSY, TRANSPORT_TARGET_CHANGED, TRANSPORT_UPDATE_REQUIRED, readTransportSnapshot, type PermissionEntry } from "../shared/protocol";
import { Controller } from "./controller";
import type { Executor } from "./executor";
import { parsePermissions } from "./permissions-parser";
import { createAdbHubServer } from "./server";

class FakeAdb {
  calls: string[][] = [];
  files: string[] = [];
  missingFiles = new Set<string>();
  devices = "List of devices attached\nSERIAL device model:Pixel_8\nOTHER offline\n";
  packages = "package:org.example\npackage:org.example.other\n";
  userPackages = "package:org.example\npackage:org.example.other\n";
  currentUser = "10\n";
  destructiveOutput = "Success\r\n";
  permissionDump = "";
  launcher = "priority=0\norg.example/.MainActivity\n";
  stopOutput = "";
  ps = "PID NAME\n111 org.example\n999 org.example.other\n";
  hold = (_args: string[]) => false;
  delayedClose = false;
  held: FakeChild[] = [];
  executor: Executor = (file, args) => {
    this.calls.push(args);
    this.files.push(file);
    if (this.missingFiles.has(file)) throw Object.assign(new Error("PRIVATE path"), { code: "ENOENT" });
    const child = new EventEmitter() as ChildProcessWithoutNullStreams;
    const stdout = new PassThrough(), stderr = new PassThrough();
    child.stdout = stdout; child.stderr = stderr; child.stdin = new PassThrough();
    let closed = false;
    const proc: FakeChild = {
      args, child, stdout, signals: [],
      close: (output = "", code = 0) => {
        if (closed) return;
        closed = true;
        stdout.write(output); stdout.end(); stderr.end(); child.emit("close", code);
      },
    };
    child.kill = (signal = "SIGTERM") => {
      proc.signals.push(signal);
      if (!this.delayedClose) queueMicrotask(() => proc.close("", 1));
      return true;
    };
    if (args.includes("logcat") || this.hold(args)) { this.held.push(proc); return child; }
    queueMicrotask(() => {
      const output = args[0] === "devices" ? this.devices : args.includes("packages") ? (args.includes("--user") ? this.userPackages : this.packages) :
        args.includes("get-current-user") ? this.currentUser : args.includes("clear") || args.includes("uninstall") ? this.destructiveOutput :
        args.includes("dumpsys") ? this.permissionDump : args.includes("resolve-activity") ? this.launcher :
        args.includes("force-stop") ? this.stopOutput : args.includes("ps") ? this.ps : "";
      proc.close(output);
    });
    return child;
  };
}
interface FakeChild {
  args: string[];
  child: ChildProcessWithoutNullStreams;
  stdout: PassThrough;
  signals: (string | number)[];
  close: (output?: string, code?: number) => void;
}
const target = { serial: "SERIAL", packageName: "org.example" };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map(close => close())); });

const permissionDump = `Permissions:
  Permission [android.permission.DECLARED] (4ca):
    sourcePackage=org.example
Packages:
  Package [org.example.other] (a1b):
    requested permissions:
      android.permission.OTHER
    User 10: installed=true
      runtime permissions:
        android.permission.CAMERA: granted=false
  Package [org.example] (abc):
    declared permissions:
      android.permission.DECLARED: prot=dangerous
    requested permissions:
      android.permission.CAMERA
      android.permission.MICROPHONE
      android.permission.INTERNET
      android.permission.VIBRATE
      android.permission.CONTACTS
      android.permission.LOCATION
      android.permission.CONFLICT
    install permissions:
      android.permission.INTERNET: granted=true
      android.permission.INTERNET: granted=false, userId=10, flags=[ SYSTEM_FIXED ]
      android.permission.INTERNET: granted=false, userId=0
      android.permission.VIBRATE: granted=true
      android.permission.VIBRATE: granted=true, userId=11
      android.permission.CONFLICT: granted=true, userId=10
      android.permission.CONFLICT: granted=false, userId=10
    User 0: installed=true
      runtime permissions:
        android.permission.CAMERA: granted=false
        android.permission.CONTACTS: granted=true
    User 10: installed=true
      domain verification:
        runtime permissions:
          android.permission.CONTACTS: granted=true
      runtime permissions:
        android.permission.CAMERA: granted=true, flags=[ USER_SET|USER_SENSITIVE_WHEN_GRANTED ]
        android.permission.MICROPHONE: granted=false, flags=[ USER_SET ]
        android.permission.CONTACTS: granted=true, userId=0
  Package [org.unrelated] (3e7):
    User 10: installed=true
      runtime permissions:
        android.permission.LOCATION: granted=true
Hidden system packages:
  Package [org.example] (2ee):
    requested permissions:
      android.permission.HIDDEN
    User 10: installed=true
      runtime permissions:
        android.permission.CONTACTS: granted=true
Shared users:
  SharedUser [shared] (A4):
    User 10: installed=true
      runtime permissions:
        android.permission.CONTACTS: granted=true
`;
const profilePermissions: PermissionEntry[] = [
  { name: "android.permission.CAMERA", status: "granted", change: "revoke" },
  { name: "android.permission.MICROPHONE", status: "not-granted", change: "grant" },
  { name: "android.permission.INTERNET", status: "not-granted" },
  { name: "android.permission.VIBRATE", status: "unknown" },
  { name: "android.permission.CONTACTS", status: "unknown" },
  { name: "android.permission.LOCATION", status: "unknown" },
  { name: "android.permission.CONFLICT", status: "unknown" },
];

describe("Разрешения приложения для конкретного пользователя Android", () => {
  const preflight = [
    ["devices", "-l"],
    ["-s", "SERIAL", "shell", "am", "get-current-user"],
    ["-s", "SERIAL", "shell", "pm", "list", "packages", "-3", "--user", "10"],
  ];
  const read = ["-s", "SERIAL", "shell", "dumpsys", "package", "org.example"];
  const camera = "android.permission.CAMERA", microphone = "android.permission.MICROPHONE";
  const cameraRow = `${camera}: granted=true, flags=[ USER_SET|USER_SENSITIVE_WHEN_GRANTED ]`;
  const modify = (change: string, permission: string) => [
    "-s", "SERIAL", "shell", "pm", change, "--user", "10", "org.example", permission,
  ];
  const start = [
    "-s", "SERIAL", "shell", "am", "start", "--user", "10", "-a",
    "android.settings.APPLICATION_DETAILS_SETTINGS", "-d", "package:org.example", "-p", "com.android.settings",
  ];
  const readPath = "/permissions?serial=SERIAL&packageName=org.example";

  async function servePermissions(fake: FakeAdb) {
    const service = createAdbHubServer({ token: "secret", executor: fake.executor, emit: async () => {} });
    const port = await service.listen(); cleanups.push(service.close);
    return (path: string, body?: unknown, authorized = true) => fetch(`http://127.0.0.1:${port}${path}`, {
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      headers: authorized ? { authorization: "Bearer secret" } : {},
    });
  }

  test("читает только запрошенные разрешения точного пакета и состояние выбранного профиля", () => {
    expect(parsePermissions(permissionDump.replaceAll("\n", "\r\n"), target.packageName, 10)).toEqual(profilePermissions);
    const owner = Object.fromEntries(parsePermissions(permissionDump, target.packageName, 0).map(row => [row.name, row.status]));
    expect(owner["android.permission.CAMERA"]).toBe("not-granted");
    expect(owner["android.permission.CONTACTS"]).toBe("granted");
    expect(owner["android.permission.INTERNET"]).toBe("not-granted");
    expect(owner["android.permission.VIBRATE"]).toBe("granted");
  });

  test("отличает пакет без запросов от нераспознанных, скрытых и вложенных записей", () => {
    const exact = "  Package [org.example] (abc):\n    versionCode=1\n";
    expect(parsePermissions(`Packages:\n${exact}`, target.packageName, 10)).toEqual([]);
    for (const dump of [
      "PRIVATE unrecognized output", `Hidden system packages:\n${exact}`, `Shared users:\n${exact}`,
      `Packages:\n${exact.replace("org.example", "org.example.other")}Hidden system packages:\n${exact}`,
      `Packages:\n  Package [org.other] (abc):\n${exact.replace(/^/gm, "  ")}`,
      `Packages:\n${exact}${exact}`, `Packages:\n${exact}    requested permissions:\n      PRIVATE value\n`,
      "\n".repeat(32_768), "x".repeat(1_000_001),
    ]) {
      expect(() => parsePermissions(dump, target.packageName, 10)).toThrow("Could not read permissions for the selected package.");
    }
  });

  test("предлагает изменение только для однозначной runtime-строки с известными изменяемыми флагами", () => {
    for (const attributes of [
      ", userId=10", ", flags=[ POLICY_FIXED|USER_SET ]", ", flags=[ SYSTEM_FIXED ]", ", flags=[ UNKNOWN_FLAG ]",
      ", flags=[ USER_SET| ]", ", flags=[], flags=[]", ", userId=0, flags=[]", ", flags=[], unexpected=true",
    ]) {
      const dump = permissionDump.replace(cameraRow, `${camera}: granted=true${attributes}`);
      expect(parsePermissions(dump, target.packageName, 10)[0]?.change).toBeUndefined();
    }
    for (const rows of [
      `${cameraRow}\n        ${cameraRow}`, `${cameraRow}\n        ${camera}: unreadable`,
      `${cameraRow}\n        ${camera}: granted=false, flags=[]`, `${cameraRow}\n          nested: unknown`,
    ]) {
      const dump = permissionDump.replace(cameraRow, rows);
      expect(parsePermissions(dump, target.packageName, 10)[0]?.change).toBeUndefined();
    }
    for (const attributes of ["", ", flags=[]", ", flags=[ USER_FIXED|USER_SENSITIVE_WHEN_DENIED|REVOKE_WHEN_REQUESTED|ONE_TIME ]"]) {
      const dump = permissionDump.replace(cameraRow, `${camera}: granted=false${attributes}`);
      expect(parsePermissions(dump, target.packageName, 10)[0]).toEqual({ name: camera, status: "not-granted", change: "grant" });
    }
    expect(parsePermissions(permissionDump.replace(cameraRow, `${camera}: granted=true`), target.packageName, 10)[0])
      .toEqual({ name: camera, status: "granted", change: "revoke" });
  });

  test("заново проверяет пользователя, пакет и направление перед grant или revoke, используя тот же ADB", async () => {
    const fake = new FakeAdb(); fake.permissionDump = permissionDump;
    const controller = new Controller(fake.executor);
    await controller.changePermission(target, 10, camera, "revoke");
    await controller.changePermission(target, 10, microphone, "grant");
    expect(fake.calls).toEqual([...preflight, read, modify("revoke", camera), ...preflight, read, modify("grant", microphone)]);
    expect(fake.files).toEqual(Array(10).fill("adb"));
  });

  test("не меняет разрешение другого пользователя или пакета и отклоняет устаревшее направление", async () => {
    const fake = new FakeAdb(); fake.permissionDump = permissionDump;
    const controller = new Controller(fake.executor);
    await expect(controller.changePermission({ ...target, serial: "OTHER" }, 10, camera, "revoke")).rejects.toThrow("Device is not ready.");
    expect(fake.calls.splice(0)).toEqual(preflight.slice(0, 1));
    await expect(controller.changePermission(target, 0, camera, "revoke")).rejects.toThrow("The current Android user has changed.");
    expect(fake.calls.splice(0)).toEqual(preflight.slice(0, 2));
    await expect(controller.changePermission({ ...target, packageName: "org.example.missing" }, 10, camera, "revoke")).rejects.toThrow("Package is not installed");
    expect(fake.calls.splice(0)).toEqual(preflight);
    for (const [permission, change] of [[camera, "grant"], ["android.permission.INTERNET", "grant"], ["android.permission.CONTACTS", "revoke"]]) {
      await expect(controller.changePermission(target, 10, permission, change)).rejects.toThrow("This permission change is no longer available.");
      expect(fake.calls.splice(0)).toEqual([...preflight, read]);
    }
    await expect(controller.changePermission(target, "10", camera, "revoke")).rejects.toThrow("Invalid Android user ID.");
    await expect(controller.changePermission(target, 10, `${camera}; id`, "revoke")).rejects.toThrow("Invalid permission name.");
    await expect(controller.changePermission(target, 10, camera, "reset")).rejects.toThrow("Invalid permission change.");
    expect(fake.calls).toEqual([]);
  });

  test("скрывает ошибки grant и revoke и не повторяет команду с другим ADB", async () => {
    for (const failure of ["exit", "denial", "missing"] as const) {
      const fake = new FakeAdb(); fake.permissionDump = permissionDump;
      fake.hold = args => args.includes(failure === "missing" ? "dumpsys" : "revoke");
      const controller = new Controller(fake.executor);
      const result = controller.changePermission(target, 10, camera, "revoke").catch((error: unknown) => error);
      const command = await eventually(() => fake.held[0], Boolean);
      if (failure === "missing") {
        fake.missingFiles.add("adb");
        command!.close(permissionDump);
      } else {
        command!.close("Permission Denial: PRIVATE details\n", failure === "exit" ? 1 : 0);
      }
      expect(await result).toEqual(new Error("Could not change the permission for the selected package."));
      expect(fake.calls).toEqual([...preflight, read, modify("revoke", camera)]);
      expect(fake.files).toEqual(Array(5).fill("adb"));
    }
  });

  test("проверяет готовность устройства и текущего пользователя без запроса списка пакетов", async () => {
    const fake = new FakeAdb(); const controller = new Controller(fake.executor);
    expect(await controller.readyDevice("SERIAL")).toEqual({ file: "adb", serial: "SERIAL" });
    expect(fake.calls.splice(0)).toEqual(preflight.slice(0, 1));
    expect(await controller.deviceUser("SERIAL", 10)).toEqual({ file: "adb", serial: "SERIAL", userId: 10 });
    expect(fake.calls.splice(0)).toEqual(preflight.slice(0, 2));
    fake.currentUser = "10.0";
    await expect(controller.deviceUser("SERIAL")).rejects.toThrow("Could not determine the current Android user.");
    expect(fake.calls).toEqual(preflight.slice(0, 2));
  });

  test("возвращает снимок и запускает только системные настройки с точными аргументами", async () => {
    const fake = new FakeAdb(); fake.permissionDump = permissionDump;
    const request = await servePermissions(fake);
    expect((await request(readPath, undefined, false)).status).toBe(401);
    expect((await request("/permissions/settings", { ...target, userId: 10 }, false)).status).toBe(401);
    expect(fake.calls).toEqual([]);
    const snapshot = await request(readPath);
    expect(snapshot.status).toBe(200);
    expect(await snapshot.json()).toEqual({ userId: 10, permissions: profilePermissions });
    const opened = await request("/permissions/settings", { ...target, userId: 10 });
    expect(opened.status).toBe(200);
    expect(await opened.json()).toEqual({ ok: true });
    expect(fake.calls).toEqual([...preflight, read, ...preflight, start]);
    expect(fake.files).toEqual(Array(8).fill("adb"));
  });

  test("останавливается до чтения или открытия при неверном устройстве, пакете или пользователе", async () => {
    const fake = new FakeAdb();
    const request = await servePermissions(fake);
    for (const userId of [undefined, null, "10", -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect((await request("/permissions/settings", { ...target, userId })).status).toBe(400);
    }
    expect(fake.calls).toEqual([]);
    expect((await request("/permissions?serial=OTHER&packageName=org.example")).status).toBe(400);
    expect(fake.calls.splice(0)).toEqual(preflight.slice(0, 1));
    expect((await request("/permissions/settings", { ...target, userId: 0 })).status).toBe(400);
    expect(fake.calls.splice(0)).toEqual(preflight.slice(0, 2));
    fake.currentUser = "user 10";
    expect((await request(readPath)).status).toBe(400);
    expect(fake.calls.splice(0)).toEqual(preflight.slice(0, 2));
    fake.currentUser = "10";
    fake.userPackages = "package:org.example.other\n";
    expect((await request(readPath)).status).toBe(400);
    expect((await request("/permissions/settings", { ...target, userId: 10 })).status).toBe(400);
    expect(fake.calls).toEqual([...preflight, ...preflight]);
  });

  test("не раскрывает дамп или отказ Android и не повторяет запуск без ограничений", async () => {
    const fake = new FakeAdb(); fake.permissionDump = "PRIVATE package dump";
    fake.hold = args => args.includes("start");
    const request = await servePermissions(fake);
    const snapshot = await request(readPath);
    expect(snapshot.status).toBe(400);
    expect(await snapshot.json()).toEqual({ message: "Could not read permissions for the selected package." });
    expect(fake.calls.splice(0)).toEqual([...preflight, read]);
    for (const [index, denial] of ["Security exception", "Permission Denial"].entries()) {
      const opening = request("/permissions/settings", { ...target, userId: 10 });
      const command = await eventually(() => fake.held[index], Boolean);
      command!.close(`Starting: Intent { PRIVATE }\n${denial}: PRIVATE details\n`);
      const response = await opening;
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ message: "Could not open Android settings for the selected package." });
      expect(fake.calls.splice(0)).toEqual([...preflight, start]);
    }
  });

  test("не меняет ADB после проверки цели", async () => {
    const fake = new FakeAdb(); fake.hold = args => args.includes("packages");
    const request = await servePermissions(fake);
    const opening = request("/permissions/settings", { ...target, userId: 10 });
    const installed = await eventually(() => fake.held[0], Boolean);
    fake.missingFiles.add("adb");
    installed!.close(fake.userPackages);
    expect((await opening).status).toBe(400);
    expect(fake.calls).toEqual([...preflight, start]);
    expect(fake.files).toEqual(Array(4).fill("adb"));
  });
});

describe("ADB actions", () => {
  test("restart resolves the selected launcher before stop and start with fixed arguments", async () => {
    const fake = new FakeAdb(); const controller = new Controller(fake.executor);
    await controller.action("restart", target);
    expect(fake.calls).toEqual([
      ["devices", "-l"],
      ["-s", "SERIAL", "shell", "pm", "list", "packages", "-3"],
      ["-s", "SERIAL", "shell", "cmd", "package", "resolve-activity", "--brief", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", "org.example"],
      ["-s", "SERIAL", "shell", "am", "force-stop", "org.example"],
      ["-s", "SERIAL", "shell", "am", "start", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", "-n", "org.example/.MainActivity"],
    ]);
  });
  test("uses a discovered bracketed IPv6 serial exactly and rejects unsafe serials", async () => {
    const fake = new FakeAdb(); fake.devices = "List of devices attached\n[::1]:5555 device\n[::2]:5555 device\n";
    const controller = new Controller(fake.executor);
    await controller.action("stop", { ...target, serial: "[::1]:5555" });
    expect(fake.calls.slice(1).every(args => args[0] === "-s" && args[1] === "[::1]:5555")).toBe(true);
    const count = fake.calls.length;
    await expect(controller.action("stop", { ...target, serial: "[::3]:5555" })).rejects.toThrow();
    expect(fake.calls.slice(count)).toEqual([["devices", "-l"]]);
    for (const value of ["-s", "[::1]:5555;id", "[::1]:5555$(id)"]) {
      const before = fake.calls.length;
      await expect(controller.action("stop", { ...target, serial: value })).rejects.toThrow();
      expect(fake.calls).toHaveLength(before);
    }
  });
  test("rejects unavailable devices, absent packages and invalid inputs without actions", async () => {
    for (const item of [
      { ...target, serial: "OTHER" }, { ...target, serial: "GONE" },
      { ...target, packageName: "org.example.missing" }, { ...target, serial: "SERIAL;id" },
      { ...target, packageName: "org.example;id" },
    ]) {
      const fake = new FakeAdb(); const controller = new Controller(fake.executor);
      await expect(controller.action("restart", item)).rejects.toThrow();
      expect(fake.calls.some(args => args.includes("am") || args.includes("resolve-activity"))).toBe(false);
    }
    const fake = new FakeAdb(); await expect(new Controller(fake.executor).action("bad", target)).rejects.toThrow();
    expect(fake.calls).toHaveLength(0);
  });
  test("refuses foreign and unsafe launchers before stopping", async () => {
    for (const launcher of ["org.other/.Main\n", "org.example/.Main;id\n", "org.example/.Main$HOME\n", "No activity found\n"]) {
      const fake = new FakeAdb(); fake.launcher = launcher;
      await expect(new Controller(fake.executor).action("restart", target)).rejects.toThrow();
      expect(fake.calls.some(args => args.includes("am"))).toBe(false);
    }
  });
  test("Android error on successful stop prevents start and is not exposed", async () => {
    const fake = new FakeAdb(); fake.stopOutput = "Error: PRIVATE details\n";
    await expect(new Controller(fake.executor).action("restart", target)).rejects.toThrow("The adb command failed.");
    expect(fake.calls.some(args => args.includes("start"))).toBe(false);
  });
});

describe("HTTP service", () => {
  test("requires token, routes requests and emits selection without state", async () => {
    const fake = new FakeAdb(); const events: unknown[][] = [];
    const service = createAdbHubServer({ token: "secret", executor: fake.executor, emit: async (...args) => { events.push(args); } });
    const port = await service.listen(); cleanups.push(service.close);
    const base = `http://127.0.0.1:${port}`;
    const request = (path: string, init: RequestInit = {}) => fetch(base + path, { ...init, headers: { authorization: "Bearer secret", ...init.headers } });
    expect((await fetch(base + "/health")).status).toBe(401);
    expect(await (await request("/health")).json()).toEqual({});
    expect(await (await request("/devices")).json()).toEqual({ devices: [
      { serial: "SERIAL", label: "Pixel 8", state: "device" }, { serial: "OTHER", label: "OTHER", state: "offline" },
    ] });
    expect(await (await request("/packages?serial=SERIAL")).json()).toEqual({ packages: ["org.example", "org.example.other"] });
    expect(await (await request("/actions", { method: "POST", body: JSON.stringify({ action: "stop", ...target }) })).json()).toEqual({ ok: true });
    expect(await (await request("/selection-changed", { method: "POST" })).json()).toEqual({ ok: true });
    expect(await (await request("/selection-changed", { method: "POST", body: "{}" })).json()).toEqual({ ok: true });
    expect(events).toEqual([[SELECTION_CHANGED], [SELECTION_CHANGED]]);
    expect((await request("/selection-changed", { method: "POST", body: '{"serial":"SERIAL"}' })).status).toBe(400);
    expect((await request("/actions", { method: "POST", body: "x" })).status).toBe(400);
    expect((await request("/actions", { method: "POST", body: "x".repeat(8193) })).status).toBe(413);
    expect((await request("/unknown")).status).toBe(404);
    expect(() => createAdbHubServer({ token: "", executor: fake.executor, emit: async () => {} })).toThrow();
  });
  test("уведомление о проектных приложениях требует bearer и принимает только пустой объект", async () => {
    const fake = new FakeAdb(); const events: unknown[][] = [];
    const service = createAdbHubServer({ token: "secret", executor: fake.executor, emit: async (...args) => { events.push(args); } });
    const port = await service.listen(); cleanups.push(service.close);
    const endpoint = `http://127.0.0.1:${port}/project-apps-changed`;
    const headers = { authorization: "Bearer secret" };
    expect((await fetch(endpoint, { method: "POST", body: "{}" })).status).toBe(401);
    expect((await fetch(endpoint, { headers })).status).toBe(404);
    for (const body of ["null", "[]", "invalid", '{"packageName":"org.example"}']) {
      expect((await fetch(endpoint, { method: "POST", headers, body })).status).toBe(400);
    }
    expect(events).toEqual([]);
    const response = await fetch(endpoint, { method: "POST", headers, body: "{}" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(events).toEqual([[PROJECT_APPS_CHANGED]]);
    expect(fake.calls).toEqual([]);
  });
});

describe("Открытие Deep Links в выбранном приложении", () => {
  const preflight = [["devices", "-l"], ["-s", "SERIAL", "shell", "pm", "list", "packages", "-3"]];
  const launch = (quotedUrl: string) => [
    "-s", "SERIAL", "shell", "am", "start", "-a", "android.intent.action.VIEW", "-c",
    "android.intent.category.BROWSABLE", "-d", quotedUrl, "-p", "org.example",
  ];

  async function serveLinks(fake: FakeAdb) {
    const service = createAdbHubServer({ token: "secret", executor: fake.executor, emit: async () => {} });
    const port = await service.listen(); cleanups.push(service.close);
    const endpoint = `http://127.0.0.1:${port}/deep-links/open`;
    return (body: unknown, authorized = true) => fetch(endpoint, {
      method: "POST", headers: authorized ? { authorization: "Bearer secret" } : {}, body: JSON.stringify(body),
    });
  }

  test("передаёт исходный URL одним аргументом Android shell и ограничивает запуск выбранным пакетом", async () => {
    const fake = new FakeAdb(); const open = await serveLinks(fake);
    const cases = [
      ["HTTPS://Example.test:443/Original?one=rock&two=it's#frag", "'HTTPS://Example.test:443/Original?one=rock&two=it'\\''s#frag'"],
      ["app+demo:открыть%2fA", "'app+demo:открыть%2fA'"],
      ["app.demo://links/item?one=1&two=2", "'app.demo://links/item?one=1&two=2'"],
    ] as const;
    expect((await open({ ...target, url: cases[0][0] }, false)).status).toBe(401);
    expect(fake.calls).toEqual([]);
    for (const [url, quotedUrl] of cases) {
      const response = await open({ ...target, url });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect(fake.calls.splice(0)).toEqual([...preflight, launch(quotedUrl)]);
    }
  });

  test("отклоняет опасные и некорректные ссылки и цели до запуска приложения", async () => {
    const fake = new FakeAdb(); const open = await serveLinks(fake);
    const url = "demo://links/item";
    for (const invalid of [
      undefined, 42, "", "/path", "./path", "//example.test", "example.test/path", "demo:",
      "http:/example.test", "https:///path", "https://", "https://[broken]", "http://example.test:99999/",
      "InTeNt://x", "android-app://x", "javascript:alert(1)", "data:text/plain,x", "file:/x", "content://x",
      "about:blank", "chrome://settings", "edge://settings", "moz-extension://x", "view-source:https://example.test",
      "demo://x/a b", "demo://x/a\n", "demo://x/\u0000", "demo://x/\u007f", "demo://x/\u0085", "demo://x/\u202e",
      "demo://x/\\y", "demo://x/\"", "demo://x/%wrong", `demo:${"x".repeat(4092)}`,
    ]) {
      const response = await open({ ...target, url: invalid });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ message: "Enter a valid HTTP(S) or Android app link." });
    }
    for (const invalid of [{ ...target, serial: "SERIAL;id" }, { ...target, packageName: "org.example;id" }]) {
      expect((await open({ ...invalid, url })).status).toBe(400);
    }
    expect(fake.calls).toEqual([]);
    expect((await open({ ...target, serial: "OTHER", url })).status).toBe(400);
    expect(fake.calls.splice(0)).toEqual(preflight.slice(0, 1));
    fake.packages = "package:org.example.other\n";
    expect((await open({ ...target, url })).status).toBe(400);
    expect(fake.calls).toEqual(preflight);
  });

  test("не повторяет запуск без пакета и не возвращает URL или детали ошибки Android", async () => {
    const fake = new FakeAdb(); fake.hold = args => args.includes("start");
    const open = await serveLinks(fake);
    const url = "demo://links/item?private=1";
    const opening = open({ ...target, url });
    const start = await eventually(() => fake.held[0], Boolean);
    start!.close(`Error: Activity not started, unable to resolve Intent { dat=${url} }\n`);
    const response = await opening;
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ message: "Could not open the link in the selected app. Check that the app supports this link and the device is connected." });
    expect(fake.calls).toEqual([...preflight, launch(`'${url}'`)]);
  });

  test("не переключается на другой ADB, если проверенный исполняемый файл исчез перед запуском", async () => {
    const fake = new FakeAdb(); fake.hold = args => args.includes("packages");
    const open = await serveLinks(fake);
    const url = "demo:item";
    const opening = open({ ...target, url });
    const installed = await eventually(() => fake.held[0], Boolean);
    fake.missingFiles.add("adb");
    installed!.close(fake.packages);
    expect((await opening).status).toBe(400);
    expect(fake.calls).toEqual([...preflight, launch(`'${url}'`)]);
    expect(fake.files).toEqual(["adb", "adb", "adb"]);
  });
});

describe("Действия с приложением для конкретного пользователя Android", () => {
  const transportId = "9223372036854775807";
  const listing = `List of devices attached\nSERIAL device model:Pixel_8 transport_id:${transportId}\nOTHER offline transport_id:2\n`;
  const preflight = [
    ["devices", "-l"],
    ["-t", transportId, "shell", "am", "get-current-user"],
    ["-t", transportId, "shell", "pm", "list", "packages", "-3", "--user", "10"],
  ];

  async function serveActions(fake: FakeAdb, rejectEmit = false) {
    fake.devices = listing;
    const events: unknown[][] = [];
    const service = createAdbHubServer({ token: "secret", executor: fake.executor, emit: async (...args) => {
      events.push(args);
      if (rejectEmit) throw new Error("PRIVATE event failure");
    } });
    const port = await service.listen(); cleanups.push(service.close);
    const base = `http://127.0.0.1:${port}`;
    const lookup = (query: Record<string, string> = target) => fetch(`${base}/action-target?${new URLSearchParams(query)}`, { headers: { authorization: "Bearer secret" } });
    const post = (path: string, body: unknown) => fetch(`${base}${path}`, {
      method: "POST", headers: { authorization: "Bearer secret" }, body: JSON.stringify(body),
    });
    const action = (action: string, snapshot: unknown) => post("/actions", { ...target, action, snapshot });
    const restart = () => post("/adb/restart-server", {});
    return { base, lookup, action, restart, post, events };
  }

  test("возвращает числовой userId и выполняет только точные команды для него; событие отправляет после удаления", async () => {
    const fake = new FakeAdb(); const hub = await serveActions(fake, true);
    expect((await fetch(`${hub.base}/action-target?${new URLSearchParams(target)}`)).status).toBe(401);
    expect(fake.calls).toEqual([]);
    const lookup = await hub.lookup();
    expect(lookup.status).toBe(200);
    const snapshot = readTransportSnapshot(await lookup.json());
    expect(snapshot).toMatchObject({ userId: 10, transportId });
    expect(fake.calls).toEqual(preflight);
    const clear = await hub.action("clear-data", snapshot);
    expect(clear.status).toBe(200);
    expect(await clear.json()).toEqual({ ok: true });
    expect(hub.events).toEqual([]);
    fake.hold = args => args.includes("uninstall");
    const deleting = hub.action("uninstall", snapshot);
    const uninstall = await eventually(() => fake.held[0], Boolean);
    expect(hub.events).toEqual([]);
    uninstall!.close("Success\n");
    const removed = await deleting;
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ ok: true });
    expect(hub.events).toEqual([[PACKAGES_CHANGED]]);
    expect(fake.calls).toEqual([
      ...preflight, ...preflight, ["-t", transportId, "shell", "pm", "clear", "--user", "10", "org.example"],
      ...preflight, ["-t", transportId, "shell", "pm", "uninstall", "--user", "10", "org.example"],
    ]);
  });

  test("отклоняет некорректные цели и ID, сменившегося пользователя и пакет, не установленный для него", async () => {
    const fake = new FakeAdb(); const hub = await serveActions(fake);
    const invalidQueries: Record<string, string>[] = [{}, { ...target, serial: "SERIAL;id" }, { ...target, packageName: "org.example;id" }];
    for (const query of invalidQueries) {
      expect((await hub.lookup(query)).status).toBe(400);
    }
    expect(fake.calls).toEqual([]);
    const snapshot = readTransportSnapshot(await (await hub.lookup()).json())!;
    expect(fake.calls.splice(0)).toEqual(preflight);
    for (const userId of [undefined, null, "10", true, -1, 10.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect((await hub.action("clear-data", { ...snapshot, userId })).status).toBe(400);
    }
    for (const invalid of [undefined, 10, { userId: 10 }, { ...snapshot, generation: "foo" }, { ...snapshot, transportId: "-s" },
      { ...snapshot, transportId: "9223372036854775808" }, { ...snapshot, extra: true }]) {
      expect((await hub.action("clear-data", invalid)).status).toBe(400);
    }
    expect(fake.calls).toEqual([]);
    expect((await hub.lookup({ ...target, serial: "OTHER" })).status).toBe(400);
    expect(fake.calls.splice(0)).toEqual(preflight.slice(0, 1));
    for (const user of ["\n", "-1\n", "10.5\n", "9007199254740992\n", "10\nPRIVATE\n"]) {
      fake.currentUser = user;
      const lookup = await hub.lookup();
      expect(lookup.status).toBe(400);
      expect(await lookup.json()).toEqual({ message: "Could not determine the current Android user." });
      expect(fake.calls.splice(0)).toEqual(preflight.slice(0, 2));
    }
    fake.currentUser = "11\n";
    expect((await hub.action("uninstall", snapshot)).status).toBe(400);
    expect(fake.calls.splice(0)).toEqual(preflight.slice(0, 2));
    fake.currentUser = "10\n";
    fake.userPackages = "package:org.example.other\n";
    expect((await hub.lookup()).status).toBe(400);
    expect((await hub.action("uninstall", snapshot)).status).toBe(400);
    expect(fake.calls.splice(0)).toEqual([...preflight, ...preflight]);
    fake.devices = "List of devices attached\nSERIAL offline\nOTHER device\n";
    expect((await hub.action("uninstall", snapshot)).status).toBe(400);
    expect(fake.calls).toEqual(preflight.slice(0, 1));
    expect(hub.events).toEqual([]);
  });

  test("не переключается на другой ADB после проверки готовности устройства", async () => {
    const fake = new FakeAdb(); const controller = new Controller(fake.executor);
    fake.devices = listing;
    const oldHome = process.env.ANDROID_HOME, oldRoot = process.env.ANDROID_SDK_ROOT;
    process.env.ANDROID_HOME = "/fake/sdk-a"; process.env.ANDROID_SDK_ROOT = "/fake/sdk-b";
    try {
      const first = "/fake/sdk-a/platform-tools/adb", second = "/fake/sdk-b/platform-tools/adb";
      fake.missingFiles.add("adb");
      const snapshot = await controller.actionTarget(target);
      fake.calls.length = 0; fake.files.length = 0;
      fake.hold = args => args.includes("get-current-user");
      const clearing = controller.action("clear-data", target, snapshot);
      const currentUser = await eventually(() => fake.held[0], Boolean);
      fake.missingFiles.add(first);
      await controller.devices();
      currentUser!.close(fake.currentUser);
      await expect(clearing).rejects.toThrow("Could not find adb.");
      expect(fake.calls).toEqual([
        preflight[0]!, preflight[1]!, preflight[0]!, preflight[0]!, preflight[0]!, preflight[2]!,
      ]);
      expect(fake.files).toEqual([first, first, first, first, second, first]);
    } finally {
      controller.shutdown();
      if (oldHome === undefined) delete process.env.ANDROID_HOME; else process.env.ANDROID_HOME = oldHome;
      if (oldRoot === undefined) delete process.env.ANDROID_SDK_ROOT; else process.env.ANDROID_SDK_ROOT = oldRoot;
    }
  });

  test("принимает только Success и не раскрывает исходный вывод ADB при ошибке", async () => {
    const fake = new FakeAdb(); const hub = await serveActions(fake);
    const snapshot = await (await hub.lookup()).json();
    for (const output of ["Failure [PRIVATE details]\n", "Success\nPRIVATE details\n", "", " Success\n"]) {
      fake.destructiveOutput = output;
      const response = await hub.action("uninstall", snapshot);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ message: "The adb command failed." });
    }
    expect(hub.events).toEqual([]);
  });

  test("не подставляет serial без штатного последнего ID и отличает смену цели от старых Tools", async () => {
    const fake = new FakeAdb(); const hub = await serveActions(fake);
    const snapshot = await (await hub.lookup()).json();
    for (const [output, message] of [
      [listing.replace(transportId, "19"), TRANSPORT_TARGET_CHANGED],
      [listing.replace(transportId, "9223372036854775808"), TRANSPORT_TARGET_CHANGED],
      [`${listing}SERIAL device transport_id:19\n`, TRANSPORT_TARGET_CHANGED],
      [listing.replace(`transport_id:${transportId}`, `transport_id:${transportId} model:Pixel`), TRANSPORT_TARGET_CHANGED],
      [listing.replace(` transport_id:${transportId}`, ""), TRANSPORT_TARGET_CHANGED],
      ["List of devices attached\nSERIAL device model:transport_id:7\n", TRANSPORT_UPDATE_REQUIRED],
    ] as const) {
      fake.calls.length = 0;
      fake.devices = output;
      const response = await hub.action("clear-data", snapshot);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ message });
      expect(fake.calls).toEqual([["devices", "-l"]]);
    }
    expect(await (await hub.lookup()).json()).toEqual({ message: TRANSPORT_UPDATE_REQUIRED });
  });

  test("резервирует сервер до preflight и удерживает резерв после SIGKILL до close", async () => {
    const fake = new FakeAdb(); const hub = await serveActions(fake);
    const snapshot = await (await hub.lookup()).json();
    fake.delayedClose = true;
    fake.hold = args => args.includes("get-current-user") || args.includes("clear");
    const clearing = hub.action("clear-data", snapshot);
    const checking = await eventually(() => fake.held[0], Boolean);
    try {
      expect(await (await hub.restart()).json()).toEqual({ message: TRANSPORT_BUSY });
      checking!.close("10\n");
      const mutation = await eventually(() => fake.held[1], Boolean);
      mutation!.stdout.write(Buffer.alloc(1_000_001));
      expect(mutation!.signals).toEqual(["SIGKILL"]);
      expect(await (await hub.restart()).json()).toEqual({ message: TRANSPORT_BUSY });
      expect(fake.calls.some(args => args[0] === "kill-server")).toBe(false);
      mutation!.close("", 1);
      expect(await (await clearing).json()).toEqual({ message: "The adb response exceeds the size limit." });
      expect((await hub.restart()).status).toBe(200);
    } finally { for (const child of fake.held) child.close("", 1); }
  });

  test("разрешает параллельные операции, но блокирует Restart до close обеих", async () => {
    const fake = new FakeAdb(); const hub = await serveActions(fake);
    fake.devices = listing.replace("OTHER offline", "OTHER device");
    const other = { ...target, serial: "OTHER" };
    const firstSnapshot = await (await hub.lookup()).json();
    const secondSnapshot = await (await hub.lookup(other)).json();
    fake.hold = args => args.includes("clear") || args.includes("uninstall");
    const clearing = hub.action("clear-data", firstSnapshot);
    try {
      const clear = await eventually(() => fake.held[0], Boolean);
      const uninstalling = hub.post("/actions", { ...other, action: "uninstall", snapshot: secondSnapshot });
      const uninstall = await eventually(() => fake.held[1], Boolean);
      expect(clear!.args.slice(0, 2)).toEqual(["-t", transportId]);
      expect(uninstall!.args.slice(0, 2)).toEqual(["-t", "2"]);
      expect(await (await hub.restart()).json()).toEqual({ message: TRANSPORT_BUSY });
      clear!.close("Success\n");
      expect((await clearing).status).toBe(200);
      expect(await (await hub.restart()).json()).toEqual({ message: TRANSPORT_BUSY });
      expect(fake.calls.some(args => args[0] === "kill-server")).toBe(false);
      uninstall!.close("Success\n");
      expect((await uninstalling).status).toBe(200);
      expect((await hub.restart()).status).toBe(200);
    } finally { for (const child of fake.held) child.close("", 1); }
  });

  test("начало даже неудачного Restart инвалидирует снимок и GET, повторно выданный ID не помогает", async () => {
    const fake = new FakeAdb(); const hub = await serveActions(fake);
    const snapshot = readTransportSnapshot(await (await hub.lookup()).json())!;
    expect((await hub.post("/adb/reconnect-offline", {})).status).toBe(200);
    expect(await (await hub.lookup()).json()).toEqual(snapshot);
    fake.hold = args => args.includes("packages") || args[0] === "kill-server";
    const pendingLookup = hub.lookup();
    const packages = await eventually(() => fake.held[0], Boolean);
    const restart = hub.restart();
    const kill = await eventually(() => fake.held[1], Boolean);
    try {
      const rejected = await hub.action("uninstall", snapshot);
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toEqual({ message: TRANSPORT_TARGET_CHANGED });
      packages!.close(fake.userPackages);
      expect(await (await pendingLookup).json()).toEqual({ message: TRANSPORT_TARGET_CHANGED });
      kill!.close("", 1);
      expect((await restart).status).toBe(400);
      const failed = await hub.action("uninstall", snapshot);
      expect(failed.status).toBe(400);
      expect(await failed.json()).toEqual({ message: TRANSPORT_TARGET_CHANGED });
      expect(fake.calls.at(-1)).toEqual(["kill-server"]);
      fake.hold = () => false;
      const replacement = readTransportSnapshot(await (await hub.lookup()).json())!;
      expect(replacement).toMatchObject({ transportId, userId: 10 });
      expect(replacement.generation).not.toBe(snapshot.generation);
    } finally { for (const child of fake.held) child.close("", 1); }
  });
});

async function serveLogcat(fake: FakeAdb, logcatPollMs?: number) {
  const events: { topic: string; data?: Batch }[] = [];
  const service = createAdbHubServer({ token: "secret", executor: fake.executor, logcatPollMs, emit: async (topic, data) => { events.push({ topic, data }); } });
  const port = await service.listen();
  cleanups.push(async () => {
    const closing = service.close();
    for (const proc of fake.held) proc.close();
    await closing;
  });
  const request = (path: string, body?: object) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? "GET" : "POST", headers: { authorization: "Bearer secret" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  async function snapshot(response: Response | Promise<Response>): Promise<Snapshot> {
    const result = await response;
    expect(result.status).toBe(200);
    return result.json() as Promise<Snapshot>;
  }
  return {
    events, request, snapshot,
    state: () => snapshot(request("/logcat/state")),
    start: () => snapshot(request("/logcat/start", target)),
  };
}

async function eventually<T>(read: () => T | Promise<T>, accept: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 2_000;
  do {
    const value = await read();
    if (accept(value)) return value;
    await Bun.sleep(5);
  } while (Date.now() < deadline);
  throw new Error("Expected condition was not reached.");
}

function identity({ state: { instanceId, runId } }: Snapshot): CaptureIdentity { return { instanceId, runId }; }
function log(pid: number, text: string) { return `01-01 12:34:56.789 ${pid} ${pid} I Test: ${text}\n`; }

describe("Захват Logcat в HTTP-сервисе", () => {
  test("симулятор использует закреплённый transport и только JDWP PID", async () => {
    const fake = new FakeAdb();
    fake.devices = "List of devices attached\nSERIAL device product:simulator_demo model:Virtual device:simulator transport_id:42\n";
    fake.hold = args => args.includes("jdwp");
    const hub = await serveLogcat(fake, 10);
    const devices = await (await hub.request("/devices")).json() as { devices: { label: string; simulator?: true }[] };
    expect(devices.devices[0]?.label).toBe("Android Simulator (SERIAL)");
    expect(devices.devices[0]?.simulator).toBe(true);
    const start = hub.start();
    const jdwp = await eventually(() => fake.held.find(proc => proc.args.includes("jdwp")), Boolean);
    jdwp!.stdout.write("111\n");
    const running = await start;
    expect(jdwp!.signals).toContain("SIGTERM");
    expect(running.state.pids).toEqual([111]);
    const reader = fake.held.find(proc => proc.args.includes("logcat"))!;
    expect(reader.args).toEqual(["-t", "42", "logcat", "-v", "threadtime", "-T", "1"]);
    expect(fake.calls.filter(args => args.includes("packages"))).toEqual([
      ["-t", "42", "shell", "pm", "list", "packages", "-3"],
      ["-t", "42", "shell", "pm", "list", "packages", "-3"],
    ]);
    reader.stdout.write(log(999, "wrong") + log(111, "right"));
    const shot = await eventually(hub.state, current => current.entries.length > 0);
    expect(shot.entries.map(entry => [entry.processName, entry.text])).toEqual([["org.example", "right"]]);
    await Bun.sleep(35);
    expect(fake.calls.some(args => args.includes("ps"))).toBe(false);
  });

  test("неизвестный JDWP и изменившийся transport не открывают logcat", async () => {
    for (const mode of ["unsupported", "malformed", "changed", "package", "missing"] as const) {
      const fake = new FakeAdb();
      fake.devices = `List of devices attached\nSERIAL device product:simulator_demo device:simulator${mode === "missing" ? "" : " transport_id:42"}\n`;
      fake.hold = args => args.includes("jdwp") && ["changed", "package", "malformed"].includes(mode);
      const hub = await serveLogcat(fake);
      if (mode === "missing") {
        const response = await hub.request("/logcat/start", target);
        expect(response.status).toBe(400);
      } else if (mode === "changed" || mode === "package" || mode === "malformed") {
        const start = hub.start();
        const jdwp = await eventually(() => fake.held.find(proc => proc.args.includes("jdwp")), Boolean);
        if (mode === "changed") fake.devices = fake.devices.replace("transport_id:42", "transport_id:43");
        if (mode === "package") fake.packages = "package:org.example.other\n";
        if (mode === "malformed") jdwp!.close("not-a-pid\n");
        else jdwp!.stdout.write("111\n");
        const shot = await start;
        expect(shot.state.status).toBe("error");
        expect(shot.state.message).toBe(mode === "changed" ? TRANSPORT_TARGET_CHANGED : mode === "package"
          ? "Package is not installed on the selected device."
          : "Could not discover the simulator process. Use Android Simulator v0.42.0 or newer, then Stop and Start capture.");
      } else {
        const shot = await hub.start();
        expect(shot.state.status).toBe("error");
        expect(shot.state.message).toContain("v0.42.0");
      }
      expect(fake.calls.some(args => args.includes("logcat"))).toBe(false);
    }
  });

  test("обычный emulator без обеих меток остаётся на ps", async () => {
    const fake = new FakeAdb();
    fake.devices = "List of devices attached\nSERIAL device product:simulator_demo model:Pixel device:generic transport_id:42\n";
    const hub = await serveLogcat(fake);
    const devices = await (await hub.request("/devices")).json() as { devices: object[] };
    expect(devices.devices[0]).not.toHaveProperty("simulator");
    fake.devices = "List of devices attached\nSERIAL device product:phone model:Phone device:phone transport_id:42\n";
    const phone = await (await hub.request("/devices")).json() as { devices: object[] };
    expect(phone.devices[0]).not.toHaveProperty("simulator");
    fake.devices = "List of devices attached\nSERIAL device product:simulator_demo model:Pixel device:generic transport_id:42\n";
    expect((await hub.start()).state.pids).toEqual([111]);
    expect(fake.calls.some(args => args.includes("ps"))).toBe(true);
    expect(fake.calls.some(args => args.includes("jdwp"))).toBe(false);
    expect(fake.calls.find(args => args.includes("logcat"))?.slice(0, 2)).toEqual(["-s", "SERIAL"]);
  });

  test("резервирует старт до проверки устройства и сохраняет один reader", async () => {
    const fake = new FakeAdb(); fake.hold = args => args[0] === "devices";
    const hub = await serveLogcat(fake);
    const initial = await hub.state();
    const starting = hub.start();
    const discovery = await eventually(() => fake.held[0], Boolean);
    expect(await hub.state()).toEqual(initial);
    const competing = await hub.request("/logcat/start", target);
    expect(competing.status).toBe(409);
    expect(await competing.json()).toEqual({ message: "A capture is already active or stopping." });
    discovery!.close(fake.devices);
    expect((await starting).state.status).toBe("running");
    expect(fake.calls.filter(args => args.includes("logcat"))).toHaveLength(1);
  });

  test("ждёт фактического закрытия reader и ps, не прерывая параллельную команду Hub", async () => {
    const fake = new FakeAdb(); fake.delayedClose = true;
    const hub = await serveLogcat(fake, 15);
    const running = await hub.start();
    fake.hold = args => args.includes("force-stop") || args.includes("ps");
    const action = hub.request("/actions", { action: "stop", ...target });
    const quick = await eventually(() => fake.held.find(proc => proc.args.includes("force-stop")), Boolean);
    const poll = await eventually(() => fake.held.find(proc => proc.args.includes("ps")), Boolean);
    const reader = fake.held.find(proc => proc.args.includes("logcat"))!;
    const stopping = hub.request("/logcat/stop", identity(running));
    await eventually(hub.state, shot => shot.state.status === "stopping");
    expect(reader.signals).toContain("SIGTERM");
    expect(poll!.signals).toContain("SIGTERM");
    expect(quick!.signals).toEqual([]);
    expect((await hub.request("/logcat/start", target)).status).toBe(409);
    reader.close();
    expect((await hub.request("/logcat/start", target)).status).toBe(409);
    quick!.close();
    expect((await action).status).toBe(200);
    poll!.close();
    expect((await hub.snapshot(stopping)).state.status).toBe("idle");
    expect(fake.calls.some(args => args.includes("kill-server"))).toBe(false);
  });

  test("сохраняет записи при ошибке, требует явный Stop и отклоняет старую идентичность той же цели", async () => {
    const fake = new FakeAdb(); fake.delayedClose = true;
    const hub = await serveLogcat(fake);
    const first = await hub.start();
    const reader = fake.held[0]!;
    reader.stdout.write(log(111, "captured"));
    reader.child.emit("error", new Error("PRIVATE adb failure"));
    const error = await hub.state();
    expect(error.state.status).toBe("error");
    expect(error.entries.map(entry => entry.text)).toEqual(["captured"]);
    expect(JSON.stringify(error)).not.toContain("PRIVATE");
    expect((await hub.request("/logcat/start", target)).status).toBe(409);
    reader.close();
    const unacknowledged = await hub.request("/logcat/start", target);
    expect(unacknowledged.status).toBe(409);
    expect(await unacknowledged.json()).toEqual({ message: "Stop the failed capture before starting again." });
    expect(await hub.state()).toEqual(error);
    const acknowledged = await hub.snapshot(hub.request("/logcat/stop", identity(first)));
    expect(acknowledged.state.status).toBe("idle");
    expect(acknowledged.entries).toEqual(error.entries);
    expect((await hub.request("/logcat/start", { ...target, serial: "OTHER" })).status).toBe(400);
    expect((await hub.request("/logcat/start", { ...target, packageName: "org.example.missing" })).status).toBe(400);
    expect(await hub.state()).toEqual(acknowledged);
    const next = await hub.start();
    expect(next.state.runId).toBe(first.state.runId + 1);
    expect(next.lastSeq).toBe(0);
    expect(next.entries).toEqual([]);
    for (const method of ["stop", "clear"]) {
      expect((await hub.request(`/logcat/${method}`, identity(first))).status).toBe(409);
      expect((await hub.request(`/logcat/${method}`, { ...identity(next), instanceId: "old-instance" })).status).toBe(409);
    }
    expect((await hub.state()).state.status).toBe("running");
    fake.held[1]!.stdout.write(log(111, "new capture"));
    const cleared = await hub.snapshot(hub.request("/logcat/clear", identity(next)));
    expect(cleared.entries).toEqual([]);
    expect(cleared.state.clearedThroughSeq).toBe(1);
  });

  test("перечитывает PID после Restart, не меняя источник, executable и runId", async () => {
    const fake = new FakeAdb(); fake.devices += "READY device\n";
    const oldHome = process.env.ANDROID_HOME, oldRoot = process.env.ANDROID_SDK_ROOT;
    process.env.ANDROID_HOME = "/fake/sdk-a"; process.env.ANDROID_SDK_ROOT = "/fake/sdk-b";
    try {
      fake.missingFiles.add("adb");
      const hub = await serveLogcat(fake, 20);
      const running = await hub.start();
      const firstFile = "/fake/sdk-a/platform-tools/adb";
      expect(fake.files[fake.calls.findIndex(args => args.includes("logcat"))]).toBe(firstFile);
      const reader = fake.held[0]!;
      reader.stdout.write(log(111, "before restart") + log(999, "foreign"));
      expect((await hub.request("/actions", { action: "restart", ...target })).status).toBe(200);
      fake.ps = "PID NAME\n999 org.example.other\n";
      await eventually(hub.state, shot => shot.state.pids.length === 0);
      // Discovery Hub повторно выбирает ADB, пока следующий ps ждёт своего результата.
      fake.hold = args => args.includes("ps");
      const poll = await eventually(() => fake.held.find(proc => proc.args.includes("ps")), Boolean);
      fake.missingFiles.add(firstFile);
      expect((await hub.request("/devices")).status).toBe(200);
      expect(fake.files).toContain("/fake/sdk-b/platform-tools/adb");
      fake.missingFiles.delete(firstFile);
      fake.ps = "PID NAME\n222 org.example:worker\n999 org.example.other\n";
      fake.hold = () => false;
      const callsBeforeRelease = fake.calls.length;
      poll!.close(fake.ps);
      await eventually(hub.state, shot => shot.state.pids[0] === 222);
      await eventually(() => fake.calls.slice(callsBeforeRelease), calls => calls.some(args => args.includes("ps")));
      expect((await hub.request("/logcat/start", { serial: "READY", packageName: "org.example.other" })).status).toBe(409);
      expect((await hub.request("/selection-changed", {})).status).toBe(200);
      reader.stdout.write(log(111, "old pid") + log(222, "after restart") + log(999, "foreign"));
      const shot = await eventually(hub.state, current => current.entries.length >= 2);
      expect(identity(shot)).toEqual(identity(running));
      expect(shot.state.serial).toBe(target.serial);
      expect(shot.state.packageName).toBe(target.packageName);
      expect(shot.entries.map(entry => [entry.processName, entry.text])).toEqual([
        ["org.example", "before restart"], ["org.example:worker", "after restart"],
      ]);
      expect(fake.calls.flatMap((args, i) => args.includes("ps") || args.includes("logcat") ? [[fake.files[i], args[1]]] : [])
        .every(([file, serial]) => file === firstFile && serial === target.serial)).toBe(true);
      await eventually(() => hub.events, events => events.some(event => event.topic === TOPIC && event.data?.entries.some(entry => entry.text === "after restart")));
      const stopped = await hub.snapshot(hub.request("/logcat/stop", identity(shot)));
      expect(stopped.entries).toEqual(shot.entries);
      expect(await hub.state()).toEqual(stopped);
    } finally {
      if (oldHome === undefined) delete process.env.ANDROID_HOME; else process.env.ANDROID_HOME = oldHome;
      if (oldRoot === undefined) delete process.env.ANDROID_SDK_ROOT; else process.env.ANDROID_SDK_ROOT = oldRoot;
    }
  });
});
