import type { AppDetails } from "../shared/protocol";
import { SafeError } from "./executor";

const invalid = () => new SafeError("Could not read details for the selected package.");
type Line = { indent: number; text: string };

export function isUnsupportedComponentsOption(output: string): boolean {
  return /^\s*(?:Unknown argument|Unknown option|Unsupported option):?\s+['"]?--all-components['"]?(?:; use -h for help)?\s*$/im.test(output);
}

export function parseAppDetails(output: string, pkg: string, withComponents: boolean): AppDetails {
  if (output.length > 1_000_000) throw invalid();
  const raw = output.split(/\r?\n/);
  if (raw.length > 32_768) throw invalid();
  const lines: Line[] = raw.filter(line => line.trim()).map(line => {
    const indent = /^[ \t]*/.exec(line)![0].length;
    return { indent, text: line.slice(indent).trimEnd() };
  });
  const sections = lines.flatMap((line, i) => line.indent === 0 && line.text === "Packages:" ? [i] : []);
  if (sections.length !== 1) throw invalid();
  const start = sections[0]!;
  let end = start + 1;
  while (end < lines.length && lines[end]!.indent > 0) end++;
  const matches = [];
  for (let i = start + 1; i < end; i++) {
    const line = lines[i]!;
    if (line.indent === 2 && /^Package \[([^\]]+)\] \([^\s()]+\):$/.exec(line.text)?.[1] === pkg) matches.push(i);
  }
  if (matches.length !== 1) throw invalid();
  const block = matches[0]!;
  let blockEnd = block + 1;
  while (blockEnd < end && lines[blockEnd]!.indent > 2) blockEnd++;
  let versionName: string | null = null, versionCode: string | null = null;
  let minSdk: number | null = null, targetSdk: number | null = null;
  let versionSeen = false, nameSeen = false, userSeen = false;
  const components: NonNullable<AppDetails["components"]> = { activities: [], services: [], receivers: [], providers: [] };
  const seen = new Set<string>();
  for (let i = block + 1; i < blockEnd; i++) {
    const line = lines[i]!;
    if (line.indent !== 4) continue;
    if (line.text.startsWith("versionCode=")) {
      if (versionSeen) throw invalid();
      versionSeen = true;
      const m = /^versionCode=(\d+)(?:\s+minSdk=(\d+))?\s+targetSdk=(\d+)$/.exec(line.text);
      if (m && m[1]!.length <= 20) {
        versionCode = m[1]!;
        const min = m[2] === undefined ? null : Number(m[2]), target = Number(m[3]);
        minSdk = min !== null && Number.isSafeInteger(min) ? min : null;
        targetSdk = Number.isSafeInteger(target) ? target : null;
      }
    } else if (line.text.startsWith("versionName=")) {
      if (nameSeen) throw invalid();
      nameSeen = true;
      const value = line.text.slice("versionName=".length);
      if (value && value !== "null" && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value)) versionName = value;
    } else if (/^User \d+:/.test(line.text)) {
      userSeen = true;
    } else {
      const group = /^(activities|services|receivers|providers):$/.exec(line.text)?.[1] as keyof typeof components | undefined;
      if (!group) continue;
      if (seen.has(group) || userSeen) throw invalid();
      seen.add(group);
      const names = new Set<string>();
      while (i + 1 < blockEnd && lines[i + 1]!.indent > 4) {
        const row = lines[++i]!;
        const match = /^([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+)\/(\.?[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*)$/.exec(row.text);
        if (row.indent !== 6 || !match || match[1] !== pkg || row.text.length > 512) throw invalid();
        names.add(row.text);
        if (names.size > 1024) throw invalid();
      }
      if (!names.size) throw invalid();
      components[group] = [...names];
    }
  }
  return { versionName, versionCode, minSdk, targetSdk, components: withComponents && versionSeen && nameSeen && userSeen && versionCode !== null && targetSdk !== null ? components : null };
}
