import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { ANDROID_USER_CHANGED, TRANSPORT_BUSY, TRANSPORT_TARGET_CHANGED, TRANSPORT_UPDATE_REQUIRED, isTransportId, readTransportSnapshot, type Action, type AdbRecovery, type AppDetails, type Device, type PermissionSnapshot, type Target, type TransportSnapshot } from "../shared/protocol";
import { isUnsupportedComponentsOption, parseAppDetails } from "./app-details";
import { AdbTimeout, AdbUnavailable, Commands, SafeError, type Executor } from "./executor";
import { isPermissionName, parsePermissions } from "./permissions-parser";

export function serial(value: unknown): string {
  if (typeof value !== "string" || !/^(?:[A-Za-z0-9_][A-Za-z0-9_.:[\]-]{0,255}|\[[0-9A-Fa-f:.]+\]:[0-9]{1,5})$/.test(value)) throw new SafeError("Invalid device serial.");
  return value;
}
export function packageName(value: unknown): string {
  if (typeof value !== "string" || value.length > 255 || !/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+$/.test(value)) throw new SafeError("Invalid package name.");
  return value;
}

const blockedDeepLinkSchemes = new Set([
  "about", "android-app", "blob", "brave", "browser", "chrome", "chrome-extension", "chrome-search", "chrome-untrusted",
  "content", "data", "devtools", "edge", "edge-extension", "file", "filesystem", "intent", "javascript", "moz-extension",
  "opera", "resource", "safari-extension", "safari-web-extension", "view-source", "vivaldi",
]);

function deepLinkUrl(value: unknown): string {
  const invalid = () => new SafeError("Enter a valid HTTP(S) or Android app link.");
  if (typeof value !== "string" || value.length > 4096 || /[\s\p{Cc}\p{Cf}\p{Cs}"<>\\`{}|^]|%(?![\da-f]{2})/iu.test(value)) throw invalid();
  const match = /^([a-z][a-z\d+.-]*):(.+)$/i.exec(value);
  if (!match) throw invalid();
  const scheme = match[1]!.toLowerCase();
  if (blockedDeepLinkSchemes.has(scheme)) throw invalid();
  const web = scheme === "http" || scheme === "https";
  if (web && !/^\/\/[^/?#]/.test(match[2]!)) throw invalid();
  try {
    const parsed = new URL(value);
    if (web && !parsed.hostname) throw invalid();
  } catch { throw invalid(); }
  return value;
}

function wifiEndpoint(value: string): string | undefined {
  if (value.length > 53) return;
  const match = /^(\d{1,3}(?:\.\d{1,3}){3}|\[[0-9A-Fa-f:.]+\]):(\d{1,5})$/.exec(value);
  if (!match) return;
  const host = match[1]!, port = Number(match[2]);
  if (port < 1 || port > 65535) return;
  if (host.startsWith("[")) {
    if (isIP(host.slice(1, -1)) !== 6) return;
    return `${new URL(`http://${host}`).hostname}:${port}`;
  }
  if (isIP(host) === 4) return `${host}:${port}`;
}

export class Controller {
  private commands: Commands;
  private generation = randomUUID();
  private protectedOperations = 0;
  private restarting = false;
  constructor(executor: Executor) { this.commands = new Commands(executor); }
  shutdown() { this.commands.shutdown(); }

  private parseDevices(output: string) {
    return output.split(/\r?\n/).slice(1).flatMap(line => {
      const match = line.trim().match(/^(\S+)\s+(device|offline|unauthorized|no permissions)(?:\s+(.*))?$/);
      if (!match) return [];
      try { serial(match[1]); } catch { return []; }
      const model = match[3]?.match(/(?:^|\s)model:(\S+)/)?.[1]?.replace(/_/g, " ");
      const fields = match[3]?.split(/\s+/) ?? [];
      const simulator = fields.includes("device:simulator") && fields.some(field => /^product:simulator_.+/.test(field));
      const device: Device = { serial: match[1]!, label: simulator ? `Android Simulator (${match[1]})` : model || match[1]!, state: match[2]!, ...(simulator ? { simulator: true as const } : {}) };
      // ADB appends the ID as the final field of the long listing.
      const transportId = fields.at(-1)?.match(/^transport_id:(.*)$/)?.[1];
      return [{ device, simulator, transportId, reportsTransport: fields.some(field => field.startsWith("transport_id:")) }];
    });
  }
  async devices(): Promise<Device[]> {
    return this.parseDevices(await this.commands.run(["devices", "-l"])).map(row => row.device);
  }
  private async wifiCommand(command: "pair" | "connect", value: unknown, code?: string) {
    const address = typeof value === "string" ? wifiEndpoint(value) : undefined;
    if (typeof value !== "string" || !address) {
      throw new SafeError("Enter an IPv4 or bracketed IPv6 address with an explicit port (1–65535).");
    }
    const failed = () => new SafeError(command === "pair"
      ? "Could not pair. Check the pairing address and code, and make sure both devices are on the same network."
      : "Could not connect. Check the connection address and make sure Wireless debugging is enabled and both devices are on the same network.");
    let output: string;
    try { output = await this.commands.runWifi(command, value, code); }
    catch (error) {
      if (error instanceof AdbUnavailable) throw new SafeError("Install or update Android SDK Platform Tools on the OpenChamber host.");
      if (error instanceof AdbTimeout) throw new SafeError("The ADB Wi-Fi command timed out. Check the address and network, then try again.");
      throw failed();
    }
    // adb pair can print its stdin prompt on the same line as the result.
    const result = output.split(/\r?\n/).filter(line => line.length > 0).at(-1) ?? "";
    const match = command === "pair"
      ? /^(?:Enter pairing code: )?Successfully paired to (\S+) \[guid=([A-Za-z0-9][A-Za-z0-9_.-]{0,254})\]$/.exec(result)
      : /^(?:already )?connected to (\S+)$/.exec(result);
    if (!match || wifiEndpoint(match[1]!) !== address) throw failed();
    return { serial: match[1]!, guid: match[2], failed };
  }
  async pairWifi(address: unknown, code: unknown): Promise<{ guid: string }> {
    if (typeof code !== "string" || !/^\d{6}$/.test(code)) throw new SafeError("Enter the six-digit pairing code shown on Android.");
    const { guid, failed } = await this.wifiCommand("pair", address, code);
    if (!guid || guid === code) throw failed();
    return { guid };
  }
  async connectWifi(address: unknown): Promise<{ serial: string }> {
    const { serial } = await this.wifiCommand("connect", address);
    return { serial };
  }
  async recoverAdb(action: AdbRecovery): Promise<void> {
    if (action === "reconnect-offline") {
      try { await this.commands.run(["reconnect", "offline"]); }
      catch { throw new SafeError("Could not reconnect offline devices."); }
      return;
    }
    if (this.protectedOperations > 0) throw new SafeError(TRANSPORT_BUSY);
    if (this.restarting) throw new SafeError("ADB recovery is in progress.");
    this.restarting = true;
    this.generation = randomUUID();
    try {
      let file: string;
      try { ({ file } = await this.commands.runSelected(["kill-server"], undefined, true)); }
      catch { throw new SafeError("Could not stop the ADB server."); }
      try { await this.commands.run(["start-server"], file, true); }
      catch { throw new SafeError("ADB server stopped, but could not be started."); }
    } finally { this.restarting = false; }
  }
  assertTransportGeneration(generation: string): void {
    if (generation !== this.generation) throw new SafeError(TRANSPORT_TARGET_CHANGED);
    if (this.restarting) throw new SafeError("ADB recovery is in progress.");
  }
  reserveProtectedOperation(snapshot: TransportSnapshot): () => void {
    this.assertTransportGeneration(snapshot.generation);
    this.protectedOperations++;
    return () => { this.protectedOperations--; };
  }
  private async ready(deviceSerial: string) {
    const { file, output } = await this.commands.runSelected(["devices", "-l"]);
    if (!this.parseDevices(output).some(({ device }) => device.serial === deviceSerial && device.state === "device")) throw new SafeError("Device is not ready.");
    return file;
  }
  async readyDevice(value: unknown): Promise<{ file: string; serial: string }> {
    const deviceSerial = serial(value);
    return { file: await this.ready(deviceSerial), serial: deviceSerial };
  }
  private async installed(deviceSerial: string, file?: string): Promise<string[]> {
    const output = await this.commands.run(["-s", deviceSerial, "shell", "pm", "list", "packages", "-3"], file);
    return output.split(/\r?\n/).flatMap(line => {
      if (!line.startsWith("package:")) return [];
      try { return [packageName(line.slice(8).trim())]; } catch { return []; }
    }).sort();
  }
  async packages(value: unknown) {
    const deviceSerial = serial(value); await this.ready(deviceSerial);
    return this.installed(deviceSerial);
  }
  async captureExecutable(target: Target): Promise<string> {
    const file = await this.ready(target.serial);
    await this.requireInstalled(target.serial, target.packageName, file);
    return file;
  }
  async captureSource(target: Target): Promise<{ file: string; transportId?: string }> {
    const { file, output } = await this.commands.runSelected(["devices", "-l"]);
    const rows = this.parseDevices(output);
    const matches = rows.filter(row => row.device.serial === target.serial);
    const row = matches[0];
    if (!row || row.device.state !== "device") throw new SafeError("Device is not ready.");
    if (!row.simulator) {
      await this.requireInstalled(target.serial, target.packageName, file);
      return { file };
    }
    const id = row.transportId;
    if (matches.length !== 1 || !isTransportId(id) || rows.some(other => other !== row && other.transportId === id)) {
      throw new SafeError(TRANSPORT_TARGET_CHANGED);
    }
    await this.requireCapturePackage(file, id, target.packageName);
    return { file, transportId: id };
  }
  async verifySimulatorCapture(target: Target, file: string, transportId: string) {
    const rows = this.parseDevices(await this.commands.run(["devices", "-l"], file));
    const matches = rows.filter(row => row.device.serial === target.serial);
    const row = matches[0];
    if (matches.length !== 1 || !row?.simulator || row.device.state !== "device" || row.transportId !== transportId ||
        rows.some(other => other !== row && other.transportId === transportId)) throw new SafeError(TRANSPORT_TARGET_CHANGED);
    await this.requireCapturePackage(file, transportId, target.packageName);
  }
  private async requireCapturePackage(file: string, transportId: string, pkg: string) {
    const output = await this.commands.run(["-t", transportId, "shell", "pm", "list", "packages", "-3"], file);
    if (!output.split(/\r?\n/).includes(`package:${pkg}`)) throw new SafeError("Package is not installed on the selected device.");
  }
  private async requireInstalled(deviceSerial: string, pkg: string, file?: string) {
    if (!(await this.installed(deviceSerial, file)).includes(pkg)) throw new SafeError("Package is not installed on the selected device.");
  }
  async deviceUser(value: unknown, expectedUserId?: number): Promise<{ file: string; serial: string; userId: number }> {
    const { file, serial: deviceSerial } = await this.readyDevice(value);
    const userId = await this.currentUser(["-s", deviceSerial], file, expectedUserId);
    return { file, serial: deviceSerial, userId };
  }
  private async currentUser(selector: string[], file: string, expectedUserId?: number, waitForClose = false) {
    const currentUser = (await this.commands.run([...selector, "shell", "am", "get-current-user"], file, waitForClose)).trim();
    const userId = Number(currentUser);
    if (!/^\d+$/.test(currentUser) || !Number.isSafeInteger(userId)) throw new SafeError("Could not determine the current Android user.");
    if (expectedUserId !== undefined && userId !== expectedUserId) throw new SafeError(ANDROID_USER_CHANGED);
    return userId;
  }
  private async verifiedActionTarget(deviceSerial: string, pkg: string, expectedUserId?: number) {
    const { file, userId } = await this.deviceUser(deviceSerial, expectedUserId);
    const installed = await this.commands.run(["-s", deviceSerial, "shell", "pm", "list", "packages", "-3", "--user", String(userId)], file);
    if (!installed.split(/\r?\n/).includes(`package:${pkg}`)) throw new SafeError("Package is not installed for the selected Android user.");
    return { file, userId };
  }
  async transportTarget(value: unknown, expected?: TransportSnapshot, waitForClose = false) {
    const deviceSerial = serial(value), generation = expected?.generation ?? this.generation;
    this.assertTransportGeneration(generation);
    const { file, output } = await this.commands.runSelected(["devices", "-l"], undefined, waitForClose);
    this.assertTransportGeneration(generation);
    const rows = this.parseDevices(output);
    const matching = rows.filter(({ device }) => device.serial === deviceSerial);
    const row = matching[0];
    if (matching.length !== 1 || row?.device.state !== "device") {
      throw new SafeError(expected || matching.length > 1 ? TRANSPORT_TARGET_CHANGED : "Device is not ready.");
    }
    if (!rows.some(row => row.reportsTransport)) throw new SafeError(TRANSPORT_UPDATE_REQUIRED);
    const { transportId } = row;
    if (!isTransportId(transportId) || (expected && expected.transportId !== transportId) ||
        rows.some(other => other !== row && other.transportId === transportId)) throw new SafeError(TRANSPORT_TARGET_CHANGED);
    const userId = await this.currentUser(["-t", transportId], file, expected?.userId, waitForClose);
    this.assertTransportGeneration(generation);
    return { file, snapshot: { userId, transportId, generation }, simulator: row.simulator };
  }
  private async protectedActionTarget(deviceSerial: string, pkg: string, expected?: TransportSnapshot) {
    const { file, snapshot } = await this.transportTarget(deviceSerial, expected, !!expected);
    this.assertTransportGeneration(snapshot.generation);
    const selector = ["-t", snapshot.transportId, "shell", "pm"];
    const installed = await this.commands.run([...selector, "list", "packages", "-3", "--user", String(snapshot.userId)], file, !!expected);
    this.assertTransportGeneration(snapshot.generation);
    if (!installed.split(/\r?\n/).includes(`package:${pkg}`)) throw new SafeError("Package is not installed for the selected Android user.");
    return { file, snapshot, selector };
  }
  async actionTarget(target: { serial: unknown; packageName: unknown }): Promise<TransportSnapshot> {
    return (await this.protectedActionTarget(serial(target.serial), packageName(target.packageName))).snapshot;
  }
  async appDetails(target: { serial: unknown; packageName: unknown }): Promise<AppDetails> {
    const deviceSerial = serial(target.serial), pkg = packageName(target.packageName);
    const file = await this.captureExecutable({ serial: deviceSerial, packageName: pkg });
    const prefix = ["-s", deviceSerial, "shell", "dumpsys", "package"];
    const output = await this.commands.run([...prefix, "--all-components", pkg], file);
    if (isUnsupportedComponentsOption(output)) {
      return parseAppDetails(await this.commands.run([...prefix, pkg], file), pkg, false);
    }
    return parseAppDetails(output, pkg, true);
  }
  async permissions(target: { serial: unknown; packageName: unknown }): Promise<PermissionSnapshot> {
    const deviceSerial = serial(target.serial), pkg = packageName(target.packageName);
    const { file, userId } = await this.verifiedActionTarget(deviceSerial, pkg);
    const output = await this.commands.run(["-s", deviceSerial, "shell", "dumpsys", "package", pkg], file);
    return { userId, permissions: parsePermissions(output, pkg, userId) };
  }
  async changePermission(target: { serial: unknown; packageName: unknown }, expectedUserId: unknown, permission: unknown, change: unknown) {
    const deviceSerial = serial(target.serial), pkg = packageName(target.packageName);
    if (typeof expectedUserId !== "number" || !Number.isSafeInteger(expectedUserId) || expectedUserId < 0) throw new SafeError("Invalid Android user ID.");
    if (!isPermissionName(permission)) throw new SafeError("Invalid permission name.");
    if (change !== "grant" && change !== "revoke") throw new SafeError("Invalid permission change.");
    const { file, userId } = await this.verifiedActionTarget(deviceSerial, pkg, expectedUserId);
    const prefix = ["-s", deviceSerial, "shell"];
    const output = await this.commands.run([...prefix, "dumpsys", "package", pkg], file);
    const entry = parsePermissions(output, pkg, userId).find(row => row.name === permission);
    if (entry?.change !== change) throw new SafeError("This permission change is no longer available.");
    const failed = () => new SafeError("Could not change the permission for the selected package.");
    let result: string;
    try {
      result = await this.commands.run([...prefix, "pm", change, "--user", String(userId), pkg, permission], file);
    } catch { throw failed(); }
    if (result.trim() !== "") throw failed();
  }
  async openPermissionSettings(target: { serial: unknown; packageName: unknown }, expectedUserId: unknown) {
    const deviceSerial = serial(target.serial), pkg = packageName(target.packageName);
    if (typeof expectedUserId !== "number" || !Number.isSafeInteger(expectedUserId) || expectedUserId < 0) throw new SafeError("Invalid Android user ID.");
    const { file, userId } = await this.verifiedActionTarget(deviceSerial, pkg, expectedUserId);
    const failed = () => new SafeError("Could not open Android settings for the selected package.");
    let output: string;
    try {
      output = await this.commands.run([
        "-s", deviceSerial, "shell", "am", "start", "--user", String(userId), "-a",
        "android.settings.APPLICATION_DETAILS_SETTINGS", "-d", `package:${pkg}`, "-p", "com.android.settings",
      ], file);
    } catch { throw failed(); }
    if (/^\s*permission denial\b/im.test(output)) throw failed();
  }
  async openDeepLink(target: { serial: unknown; packageName: unknown }, value: unknown) {
    const deviceSerial = serial(target.serial), pkg = packageName(target.packageName), url = deepLinkUrl(value);
    const file = await this.ready(deviceSerial);
    await this.requireInstalled(deviceSerial, pkg, file);
    // ADB объединяет аргументы после shell: кавычки обязан обработать удалённый shell.
    const quotedUrl = `'${url.replaceAll("'", "'\\''")}'`;
    try {
      await this.commands.run([
        "-s", deviceSerial, "shell", "am", "start", "-a", "android.intent.action.VIEW", "-c",
        "android.intent.category.BROWSABLE", "-d", quotedUrl, "-p", pkg,
      ], file);
    } catch { throw new SafeError("Could not open the link in the selected app. Check that the app supports this link and the device is connected."); }
  }
  async action(action: unknown, target: { serial: unknown; packageName: unknown }, input?: unknown) {
    const deviceSerial = serial(target.serial), pkg = packageName(target.packageName);
    if (action === "clear-data" || action === "uninstall") {
      const snapshot = readTransportSnapshot(input);
      if (!snapshot) throw new SafeError("Invalid ADB target snapshot.");
      const release = this.reserveProtectedOperation(snapshot);
      try {
        const { file, selector } = await this.protectedActionTarget(deviceSerial, pkg, snapshot);
        const command = action === "clear-data" ? "clear" : "uninstall";
        const output = await this.commands.run([...selector, command, "--user", String(snapshot.userId), pkg], file, true);
        if (!/^Success(?:\r?\n)?$/.test(output)) throw new SafeError("The adb command failed.");
      } finally { release(); }
      return;
    }
    if (action !== "launch" && action !== "stop" && action !== "restart") throw new SafeError("Invalid action.");
    const selectedAction: Action = action;
    await this.ready(deviceSerial);
    await this.requireInstalled(deviceSerial, pkg);
    const prefix = ["-s", deviceSerial, "shell"];
    let component: string | undefined;
    if (selectedAction !== "stop") {
      const output = await this.commands.run([...prefix, "cmd", "package", "resolve-activity", "--brief", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", pkg]);
      const lines = output.trim().split(/\r?\n/);
      component = lines.at(-1)?.trim();
      const match = component?.match(/^([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+)\/(\.?[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)$/);
      if (!match || match[1] !== pkg) throw new SafeError("No valid launcher activity found.");
    }
    if (selectedAction !== "launch") await this.commands.run([...prefix, "am", "force-stop", pkg]);
    if (component) await this.commands.run([...prefix, "am", "start", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", "-n", component]);
  }
}
