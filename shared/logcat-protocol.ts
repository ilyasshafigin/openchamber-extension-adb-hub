export const TOPIC = 'logcat.batch';
export const LIMITS = {
  entryChars: 8_000,
  processNameChars: 256,
  bufferEntries: 5_000,
  bufferChars: 2_000_000,
  eventChars: 40_000,
  eventIntervalMs: 250,
  pendingEntries: 1_000,
  pendingChars: 250_000,
  snapshotChars: 180_000,
  clipboardChars: 32_000,
} as const;

export type Level = 'V' | 'D' | 'I' | 'W' | 'E' | 'F';
export interface LogEntry {
  seq: number;
  runId: number;
  time: string;
  pid: number;
  processName?: string;
  tid: number;
  level: Level;
  tag: string;
  text: string;
  truncated: boolean;
}

export interface CaptureIdentity {
  instanceId: string;
  runId: number;
}

export interface CaptureState extends CaptureIdentity {
  revision: number;
  status: 'idle' | 'starting' | 'running' | 'stopping' | 'error';
  serial: string | null;
  packageName: string | null;
  pids: number[];
  message: string;
  lastSeq: number;
  clearedThroughSeq: number;
  dropped: { buffer: number; delivery: number; truncated: number };
}

export interface Batch {
  state: CaptureState;
  entries: LogEntry[];
}

export interface Snapshot extends Batch {
  firstSeq: number;
  lastSeq: number;
  omitted: number;
}
