import type { Level, LogEntry } from '../shared/logcat-protocol';

export const MAX_FAVORITES = 30;
export const MAX_QUERY_LENGTH = 512;
const MAX_SUGGESTIONS = 12;
const levels: Level[] = ['V', 'D', 'I', 'W', 'E', 'F'];
const canonicalLevelNames = ['VERBOSE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'];
const levelNames: Record<string, Level> = {
  V: 'V', VERBOSE: 'V', D: 'D', DEBUG: 'D', I: 'I', INFO: 'I',
  W: 'W', WARN: 'W', E: 'E', ERROR: 'E', F: 'F', FATAL: 'F', ASSERT: 'F',
};

export type Suggestion = { label: string; query: string; caret: number };
type Token = { start: number; end: number; raw: string };

// Whitespace inside quotes belongs to the same token; backslash escapes quotes and itself.
function tokens(query: string): Token[] {
  const result: Token[] = [];
  let i = 0;
  while (i < query.length) {
    if (/\s/.test(query[i]!)) { i++; continue; }
    const start = i;
    if (query[i] === '(' || query[i] === ')') {
      i++;
      result.push({ start, end: i, raw: query.slice(start, i) });
      continue;
    }
    let quoted = false;
    while (i < query.length) {
      const char = query[i]!;
      if (char === '\\' && quoted && i + 1 < query.length) { i += 2; continue; }
      if (char === '"') quoted = !quoted;
      else if (!quoted && (/\s/.test(char) || char === '(' || char === ')')) break;
      i++;
    }
    result.push({ start, end: i, raw: query.slice(start, i) });
  }
  return result;
}

function tagValue(value: string): string {
  if (!value.startsWith('"')) return value;
  const content = value.slice(1, value.endsWith('"') && value.length > 1 ? -1 : undefined);
  return content.replace(/\\(["\\])/g, '$1');
}

type Check = (entry: LogEntry) => boolean;
type Term = { check: Check; group?: string; text?: string; empty?: boolean };

function term(raw: string): Term {
  const field = /^(-?)(tag|message|process):(.*)$/i.exec(raw);
  if (field) {
    const value = tagValue(field[3]!).toLowerCase();
    if (!value) return { check: () => true, empty: true };
    const key = field[2]!.toLowerCase();
    const negative = field[1] === '-';
    return {
      group: negative ? undefined : key,
      check: (entry) => {
        const source = key === 'tag' ? entry.tag : key === 'message' ? entry.text : entry.processName;
        return (source?.toLowerCase().includes(value) ?? false) !== negative;
      },
    };
  }
  const level = /^(level|is):(.*)$/i.exec(raw);
  if (level) {
    const value = level[2]!.toUpperCase();
    if (!value) return { check: () => true, empty: true };
    const name = Object.hasOwn(levelNames, value) ? levelNames[value] : undefined;
    if (name) {
      const exact = level[1]!.toLowerCase() === 'is';
      return { group: 'level', check: (entry) => exact ? entry.level === name : levels.indexOf(entry.level) >= levels.indexOf(name) };
    }
    if (level[1]!.toLowerCase() === 'is' && value === 'CRASH') {
      return { group: 'exception', check: (entry) =>
        (entry.level === 'E' && entry.tag === 'AndroidRuntime' && entry.text.startsWith('FATAL EXCEPTION')) ||
        (entry.level === 'F' && (entry.tag === 'DEBUG' || entry.tag === 'libc')) };
    }
    if (level[1]!.toLowerCase() === 'is' && value === 'STACKTRACE') {
      return { group: 'exception', check: (entry) => /(?:^|\n)\s*at .+\(.+\)(?:\n|$)/.test(entry.text) };
    }
  }
  return { text: raw, check: (entry) => entry.text.toLowerCase().includes(raw.toLowerCase()) };
}

export function compileQuery(query: string): Check {
  const items = tokens(query);
  const explicit = items.some(({ raw }) => raw === '|' || raw === '&' || raw === '(' || raw === ')');
  const literal = () => {
    const value = query.toLowerCase();
    return (entry: LogEntry) => entry.text.toLowerCase().includes(value);
  };
  let position = 0;
  let invalid = false;
  if (explicit) {
    for (const { raw } of items) {
      let quoted = false;
      for (let i = 0; i < raw.length; i++) {
        if (quoted && raw[i] === '\\' && i + 1 < raw.length) { i++; continue; }
        if (raw[i] === '"') quoted = !quoted;
      }
      if (quoted) { invalid = true; break; }
    }
  }
  const atom = (): Term | undefined => {
    const raw = items[position]?.raw;
    if (!raw || raw === ')' || raw === '|' || raw === '&') return undefined;
    position++;
    if (raw === '(') {
      const result = or();
      if (!result || items[position]?.raw !== ')') { invalid = true; return undefined; }
      position++;
      return result.group ? result : { check: result.check };
    }
    const result = term(raw);
    if (explicit && /^(?:level|is):/i.test(raw) && result.text !== undefined) invalid = true;
    if (explicit && result.text !== undefined && raw.startsWith('"')) {
      const value = tagValue(raw).toLowerCase();
      return { text: value, check: (entry) => entry.text.toLowerCase().includes(value) };
    }
    if (explicit && result.empty) invalid = true;
    return result;
  };
  const and = (): Term | undefined => {
    let left = atom();
    while (left && items[position]?.raw === '&') {
      position++;
      const right = atom();
      if (!right) { invalid = true; return undefined; }
      const previous = left.check;
      left = { check: (entry) => previous(entry) && right.check(entry) };
    }
    return left;
  };
  const or = (): Term | undefined => {
    let left = and();
    while (left && items[position]?.raw === '|') {
      position++;
      const right = and();
      if (!right) { invalid = true; return undefined; }
      const previous = left.check;
      left = { check: (entry) => previous(entry) || right.check(entry) };
    }
    return left;
  };
  const groups = new Map<string, Check[]>();
  const checks: Check[] = [];
  const text: string[] = [];
  while (position < items.length && !invalid) {
    const result = or();
    if (!result) { invalid = true; break; }
    if (result.empty) continue;
    if (result.text !== undefined) {
      if (explicit) checks.push(result.check);
      else text.push(result.text);
    }
    else if (result.group) {
      const group = groups.get(result.group) ?? [];
      group.push(result.check);
      groups.set(result.group, group);
    } else checks.push(result.check);
  }
  if (invalid) return literal();
  const phrase = text.join(' ').toLowerCase();
  const groupedChecks = [...groups.values()];
  return (entry) => (!phrase || entry.text.toLowerCase().includes(phrase)) &&
    checks.every((check) => check(entry)) && groupedChecks.every((group) => group.some((check) => check(entry)));
}

// Replace the complete tag or level token at the caret, preserving surrounding text; no space is added.
export function querySuggestions(query: string, caret: number, entries: readonly LogEntry[]): Suggestion[] {
  const position = Number.isFinite(caret) ? Math.max(0, Math.min(query.length, Math.trunc(caret))) : 0;
  const token = tokens(query).find((item) => position >= item.start && position <= item.end);
  if (!token) return [];
  const match = /^(-?(?:tag|process):|level:|is:)(.*)$/i.exec(token.raw);
  if (!match || position < token.start + match[1]!.length) return [];
  const keyName = match[1]!.toLowerCase();
  const isField = keyName.includes('tag:') || keyName.includes('process:');
  const partial = query.slice(token.start + match[1]!.length, position);
  const prefix = (isField ? tagValue(partial) : partial).toLowerCase();
  const labels = isField
    ? [...new Set(entries.map((entry) => keyName.includes('tag:') ? entry.tag : entry.processName).filter((value): value is string => !!value && value.toLowerCase().includes(prefix)))]
    : (keyName === 'is:' ? [...canonicalLevelNames, 'CRASH', 'STACKTRACE'] : canonicalLevelNames).filter((name) => name.toLowerCase().startsWith(prefix));
  if (isField) labels.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase(), 'en') || a.localeCompare(b, 'en'));
  const seen = new Set<string>();
  const suggestions: Suggestion[] = [];
  for (const label of labels) {
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const value = isField && /[\s"\\()]/.test(label) ? `"${label.replace(/["\\]/g, '\\$&')}"` : label;
    const replacement = match[1]! + value;
    if (query.length - (token.end - token.start) + replacement.length > MAX_QUERY_LENGTH) continue;
    suggestions.push({ label, query: query.slice(0, token.start) + replacement + query.slice(token.end), caret: token.start + replacement.length });
    if (suggestions.length === MAX_SUGGESTIONS) break;
  }
  return suggestions;
}

export function readFavorites(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const favorites: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const query = item.trim();
    if (!query || query.length > MAX_QUERY_LENGTH || seen.has(query)) continue;
    seen.add(query);
    favorites.push(query);
    if (favorites.length === MAX_FAVORITES) break;
  }
  return favorites;
}
