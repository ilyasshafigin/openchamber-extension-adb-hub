import { LIMITS } from '../shared/logcat-protocol';
import type { Batch, CaptureState, Level, LogEntry, Snapshot } from '../shared/logcat-protocol';

const levels: Level[] = ['V', 'D', 'I', 'W', 'E', 'F'];

const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
function isEntry(v: unknown): v is LogEntry {
  return object(v) && integer(v.seq) && integer(v.runId) && integer(v.pid) && integer(v.tid)
    && typeof v.time === 'string' && typeof v.tag === 'string' && typeof v.text === 'string'
    && (!('processName' in v) || (typeof v.processName === 'string' && v.processName.length <= LIMITS.processNameChars))
    && typeof v.level === 'string' && levels.includes(v.level as Level) && typeof v.truncated === 'boolean';
}
function isState(v: unknown): v is CaptureState {
  return object(v) && typeof v.instanceId === 'string' && integer(v.runId) && integer(v.revision)
    && ['idle', 'starting', 'running', 'stopping', 'error'].includes(String(v.status))
    && (v.serial === null || typeof v.serial === 'string') && (v.packageName === null || typeof v.packageName === 'string')
    && Array.isArray(v.pids) && v.pids.every(integer) && typeof v.message === 'string'
    && integer(v.lastSeq) && integer(v.clearedThroughSeq) && object(v.dropped)
    && integer(v.dropped.buffer) && integer(v.dropped.delivery) && integer(v.dropped.truncated);
}
export function isBatch(v: unknown): v is Batch {
  return object(v) && isState(v.state) && Array.isArray(v.entries) && v.entries.every(isEntry);
}
export function isSnapshot(v: unknown): v is Snapshot {
  return isBatch(v) && object(v) && integer(v.firstSeq) && integer(v.lastSeq) && integer(v.omitted);
}

export class LogModel {
  state: CaptureState | null = null;
  entries: LogEntry[] = [];
  paused = false;
  omitted = 0;
  localDropped = 0;

  // Snapshot is authoritative for the instance, while a newer same-instance event wins by revision.
  snapshot(snapshot: Snapshot): void {
    const old = this.state;
    const same = old?.instanceId === snapshot.state.instanceId;
    if (!same) { this.entries = []; this.localDropped = 0; this.omitted = 0; }
    const newer = same && old.revision > snapshot.state.revision;
    if (!newer) this.state = snapshot.state;
    if (!newer && same && old.runId !== snapshot.state.runId) { this.localDropped = 0; this.omitted = 0; }
    if (this.state?.runId === snapshot.state.runId) this.omitted = snapshot.omitted;
    this.merge(snapshot.entries);
  }

  batch(batch: Batch): boolean {
    const old = this.state;
    if (!old || old.instanceId !== batch.state.instanceId) return true;
    if (batch.state.runId < old.runId) return false;
    if (batch.state.revision >= old.revision) {
      if (batch.state.runId !== old.runId) { this.localDropped = 0; this.omitted = 0; }
      this.state = batch.state;
    }
    const current = this.state!;
    if (batch.state.runId !== current.runId) return false;
    const before = Math.max(current.clearedThroughSeq, ...this.entries.filter((entry) => entry.runId === current.runId).map((entry) => entry.seq));
    const incoming = batch.entries.filter((entry) => entry.runId === current.runId && entry.seq > before);
    const gap = incoming.length > 0 && incoming[0]!.seq > before + 1;
    this.merge(batch.entries);
    return gap;
  }

  private merge(incoming: LogEntry[]): void {
    const state = this.state;
    if (!state) return;
    const map = new Map<number, LogEntry>();
    for (const entry of [...this.entries, ...incoming]) {
      if (entry.seq > state.clearedThroughSeq && entry.runId === state.runId) map.set(entry.seq, entry);
    }
    const sorted = [...map.values()].sort((a, b) => a.seq - b.seq);
    let chars = sorted.reduce((n, entry) => n + entry.text.length + entry.tag.length + entry.time.length + (entry.processName?.length ?? 0), 0);
    let start = 0;
    while (start < sorted.length && (sorted.length - start > LIMITS.bufferEntries || chars > LIMITS.bufferChars)) {
      const entry = sorted[start++]!;
      chars -= entry.text.length + entry.tag.length + entry.time.length + (entry.processName?.length ?? 0);
    }
    this.localDropped += start;
    this.entries = sorted.slice(start);
  }
}
