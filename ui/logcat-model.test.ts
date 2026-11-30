import { describe, expect, test } from 'bun:test';
import type { Batch, CaptureState, LogEntry } from '../shared/logcat-protocol';
import { LogModel } from './logcat-model';

const state = (runId: number, revision: number, clearedThroughSeq = 0): CaptureState => ({
  instanceId: 'instance', runId, revision, clearedThroughSeq, status: 'running',
  serial: 'device', packageName: 'app', pids: [], message: '', lastSeq: 100,
  dropped: { buffer: 0, delivery: 0, truncated: 0 },
});
const entry = (runId: number, seq: number): LogEntry => ({
  runId, seq, time: '', pid: 1, tid: 1, level: 'I', tag: '', text: '', truncated: false,
});
const batch = (runId: number, revision: number, seq: number, cleared = 0): Batch => ({
  state: state(runId, revision, cleared), entries: [entry(runId, seq)],
});

describe('границы последовательности Logcat', () => {
  test('пропуск в новом захвате запрашивает снимок независимо от предыдущего', () => {
    const model = new LogModel();
    model.snapshot({ ...batch(1, 1, 100), firstSeq: 100, lastSeq: 100, omitted: 0 });
    expect(model.batch(batch(2, 2, 4))).toBe(true);
    expect(model.entries.map((item) => [item.runId, item.seq])).toEqual([[2, 4]]);
  });

  test('очищенные записи не считаются пропуском', () => {
    const model = new LogModel();
    model.snapshot({ ...batch(1, 1, 100), firstSeq: 100, lastSeq: 100, omitted: 0 });
    expect(model.batch(batch(2, 2, 4, 3))).toBe(false);
  });

  test('устаревшее событие предыдущего захвата игнорируется', () => {
    const model = new LogModel();
    model.snapshot({ ...batch(2, 2, 1), firstSeq: 1, lastSeq: 1, omitted: 0 });
    expect(model.batch(batch(1, 1, 100))).toBe(false);
    expect(model.entries.map((item) => item.runId)).toEqual([2]);
  });
});
