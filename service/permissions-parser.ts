import type { PermissionEntry } from "../shared/protocol";
import { SafeError } from "./executor";

type Status = PermissionEntry["status"];
interface Line { indent: number; text: string }

export function isPermissionName(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_.]{0,254}$/.test(value);
}

const mutableFlags = new Set([
  "USER_SET", "USER_FIXED", "USER_SENSITIVE_WHEN_GRANTED", "USER_SENSITIVE_WHEN_DENIED",
  "REVOKE_WHEN_REQUESTED", "ONE_TIME",
]);
const invalidDump = () => new SafeError("Could not read permissions for the selected package.");

function* children(lines: Line[], parent: number, end: number): Generator<[Line, number, number]> {
  const level = lines[parent]?.indent ?? -1;
  let childLevel = Infinity;
  for (let i = parent + 1; i < end; i++) childLevel = Math.min(childLevel, lines[i]!.indent);
  if (childLevel <= level) throw invalidDump();
  for (let i = parent + 1; i < end;) {
    let next = i + 1;
    while (next < end && lines[next]!.indent > childLevel) next++;
    yield [lines[i]!, i, next];
    i = next;
  }
}

function readGrants(
  lines: Line[], start: number, end: number, userId: number, runtime: boolean,
  explicit: Map<string, Status>, unscoped?: Map<string, Status>, changes?: Map<string, PermissionEntry["change"]>,
) {
  for (const [line, rowStart, rowEnd] of children(lines, start, end)) {
    if (line.text.length > 2048) throw invalidDump();
    const colon = line.text.indexOf(":");
    const name = colon === -1 ? line.text : line.text.slice(0, colon).trimEnd();
    const repeated = changes?.has(name);
    if (changes && isPermissionName(name)) changes.set(name, undefined);
    const row = /^([^:]+):\s*granted=([^,\s]*)(.*)$/.exec(line.text);
    if (!row || !isPermissionName(row[1])) continue;
    const [, , value, attributes] = row;
    const [prefix, ...fields] = attributes!.split(",").map(field => field.trim());
    const ids = fields.flatMap(field => /^userId=(\d+)$/.exec(field)?.[1] ?? []);
    const syntaxKnown = prefix === "" && fields.length <= 2 &&
      fields.every(field => /^flags=\[[A-Z0-9_| ]*\]$|^userId=\d+$/.test(field));
    const grants = ids.length === 0 ? (runtime ? explicit : unscoped) : explicit;
    if (!grants || (ids.length > 0 && !ids.some(id => Number(id) === userId))) continue;
    const status: Status = !syntaxKnown || ids.length > 1 ? "unknown" :
      value === "true" ? "granted" : value === "false" ? "not-granted" : "unknown";
    const previous = grants.get(name);
    grants.set(name, previous === undefined || previous === status ? status : "unknown");
    if (!changes || repeated || rowEnd !== rowStart + 1 || status === "unknown") continue;
    // AOSP не выводит атрибут flags, если маска флагов равна нулю.
    if (attributes !== "") {
      const flags = fields.filter(field => field.startsWith("flags="));
      if (flags.length !== 1) continue;
      const contents = flags[0]!.slice("flags=[".length, -1).trim();
      if (contents && !contents.split("|").every(flag => mutableFlags.has(flag.trim()))) continue;
    }
    changes.set(name, status === "granted" ? "revoke" : "grant");
  }
}

export function parsePermissions(output: string, packageName: string, userId: number): PermissionEntry[] {
  if (output.length > 1_000_000) throw invalidDump();
  const rawLines = output.split(/\r?\n/);
  if (rawLines.length > 32_768) throw invalidDump();
  const lines: Line[] = [];
  for (const raw of rawLines) {
    if (!raw.trim()) continue;
    const leading = /^[ \t]*/.exec(raw)![0];
    lines.push({ indent: leading.length, text: raw.slice(leading.length).trimEnd() });
  }

  const sections = [...children(lines, -1, lines.length)].filter(([line]) => line.indent === 0 && line.text === "Packages:");
  if (sections.length !== 1) throw invalidDump();
  const [, sectionStart, sectionEnd] = sections[0]!;
  const packages = [...children(lines, sectionStart, sectionEnd)].filter(([line]) =>
    /^Package \[([^\]]+)\] \([^\s()]+\):$/.exec(line.text)?.[1] === packageName);
  if (packages.length !== 1) throw invalidDump();
  const [, packageStart, packageEnd] = packages[0]!;

  const requested = new Set<string>();
  const runtime = new Map<string, Status>();
  const runtimeChanges = new Map<string, PermissionEntry["change"]>();
  const install = new Map<string, Status>();
  // У старых дампов нет привязки install-разрешения к дополнительному пользователю.
  const ownerInstall = userId === 0 ? new Map<string, Status>() : undefined;
  const seen = new Set<string>();
  const unique = (section: string) => {
    if (seen.has(section)) throw invalidDump();
    seen.add(section);
  };
  for (const [line, start, end] of children(lines, packageStart, packageEnd)) {
    if (line.text === "requested permissions:") {
      unique("requested");
      for (const [row, rowStart, rowEnd] of children(lines, start, end)) {
        if (rowEnd !== rowStart + 1 || !isPermissionName(row.text)) throw invalidDump();
        requested.add(row.text);
        if (requested.size > 1024) throw invalidDump();
      }
    } else if (line.text === "install permissions:") {
      unique("install");
      readGrants(lines, start, end, userId, false, install, ownerInstall);
    } else {
      const user = /^User (\d+):(?:\s|$)/.exec(line.text);
      if (!user || Number(user[1]) !== userId) continue;
      unique("user");
      for (const [section, sectionStart, sectionEnd] of children(lines, start, end)) {
        if (section.text !== "runtime permissions:") continue;
        unique("runtime");
        readGrants(lines, sectionStart, sectionEnd, userId, true, runtime, undefined, runtimeChanges);
      }
    }
  }
  return [...requested].map(name => {
    const status = runtime.get(name) ?? install.get(name) ?? ownerInstall?.get(name) ?? "unknown";
    const change = runtimeChanges.get(name);
    return change ? { name, status, change } : { name, status };
  });
}
