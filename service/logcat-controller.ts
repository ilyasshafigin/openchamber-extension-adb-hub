import { randomUUID } from "node:crypto";
import { LIMITS, TOPIC, type Batch, type CaptureIdentity, type CaptureState, type LogEntry, type Snapshot } from "../shared/logcat-protocol";
import type { Target } from "../shared/protocol";
import { CaptureCommands } from "./capture-executor";
import { packageName, serial } from "./controller";
import { SafeError, type Executor } from "./executor";
import { parseProcesses, ThreadtimeParser } from "./parser";

export class CaptureConflict extends SafeError {}

interface Source extends Target { file: string; transportId?: string }
interface Options {
  executor: Executor;
  captureSource: (target: Target) => Promise<{ file: string; transportId?: string }>;
  verifySimulatorCapture: (target: Target, file: string, transportId: string) => Promise<void>;
  emit: (topic: string, batch: Batch) => Promise<unknown>;
  pollMs?: number;
}

const WAITING = "Waiting for app processes…";

export class LogcatController {
  private commands: CaptureCommands;
  private epoch = 0;
  private closed = false;
  private validating = false;
  private cleanup?: Promise<void>;
  private pollTimer?: ReturnType<typeof setTimeout>;
  private flushTimer?: ReturnType<typeof setTimeout>;
  private eventTimer?: ReturnType<typeof setTimeout>;
  private pending: LogEntry[] = [];
  private pendingChars = 0;
  private entries: LogEntry[] = [];
  private chars = 0;
  private sending = false;
  private dirty = false;
  private lastEmit = 0;
  private parser?: ThreadtimeParser;
  private processes = new Map<number, string | undefined>();
  private state: CaptureState = {
    instanceId: randomUUID(), runId: 0, revision: 0, status: "idle",
    serial: null, packageName: null, pids: [], message: "Capture has not started.",
    lastSeq: 0, clearedThroughSeq: 0, dropped: { buffer: 0, delivery: 0, truncated: 0 },
  };

  constructor(private options: Options) { this.commands = new CaptureCommands(options.executor); }

  private changed() { this.state.revision++; this.dirty = true; this.schedule(); }
  snapshot(): Snapshot {
    const state = structuredClone(this.state);
    const entries: LogEntry[] = [];
    let size = JSON.stringify({ state, entries, firstSeq: 0, lastSeq: state.lastSeq, omitted: this.entries.length }).length + 64;
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const entry = this.entries[i]!;
      const cost = JSON.stringify(entry).length + 1;
      if (size + cost > LIMITS.snapshotChars) break;
      size += cost; entries.push(entry);
    }
    entries.reverse();
    return { state, entries, firstSeq: entries[0]?.seq ?? 0, lastSeq: state.lastSeq, omitted: this.entries.length - entries.length };
  }
  private schedule(delay: number = LIMITS.eventIntervalMs) {
    if (this.closed || this.sending || this.eventTimer || !this.dirty) return;
    this.eventTimer = setTimeout(() => { this.eventTimer = undefined; void this.deliver(); }, Math.max(delay, LIMITS.eventIntervalMs - (Date.now() - this.lastEmit)));
  }
  private async deliver() {
    if (this.closed || this.sending || !this.dirty) return;
    const entries: LogEntry[] = [];
    let size = JSON.stringify({ state: this.state, entries }).length + 32;
    while (this.pending.length) {
      const entry = this.pending[0]!;
      const cost = JSON.stringify(entry).length + 1;
      if (size + cost > LIMITS.eventChars) {
        if (entries.length) break;
        this.pending.shift(); this.pendingChars -= this.cost(entry); this.state.dropped.delivery++; this.state.revision++;
        continue;
      }
      size += cost; entries.push(this.pending.shift()!); this.pendingChars -= this.cost(entry);
    }
    const batch: Batch = { state: structuredClone(this.state), entries };
    this.dirty = false; this.sending = true; this.lastEmit = Date.now();
    let delay: number = LIMITS.eventIntervalMs;
    try { await this.options.emit(TOPIC, batch); }
    catch {
      if (batch.state.runId === this.state.runId) {
        const lost = entries.filter(entry => entry.seq > this.state.clearedThroughSeq).length;
        if (lost) { this.state.dropped.delivery += lost; this.state.revision++; }
        this.dirty = true;
        delay = 1000;
      }
    } finally {
      this.sending = false; this.dirty ||= this.pending.length > 0;
      this.schedule(delay);
    }
  }
  private cost(entry: LogEntry) { return entry.text.length + entry.tag.length + entry.time.length + (entry.processName?.length ?? 0) + 100; }
  private append(data: Omit<LogEntry, "seq" | "runId">, epoch: number) {
    if (epoch !== this.epoch || this.closed) return;
    const entry: LogEntry = { ...data, seq: ++this.state.lastSeq, runId: this.state.runId };
    if (entry.truncated) this.state.dropped.truncated++;
    const cost = this.cost(entry);
    this.entries.push(entry); this.chars += cost;
    while (this.entries.length > LIMITS.bufferEntries || this.chars > LIMITS.bufferChars) { this.chars -= this.cost(this.entries.shift()!); this.state.dropped.buffer++; }
    this.pending.push(entry); this.pendingChars += cost;
    while (this.pending.length > LIMITS.pendingEntries || this.pendingChars > LIMITS.pendingChars) { this.pendingChars -= this.cost(this.pending.shift()!); this.state.dropped.delivery++; }
    this.changed();
  }
  private requireIdentity(identity: CaptureIdentity) {
    if (!this.state.runId || identity.runId !== this.state.runId || identity.instanceId !== this.state.instanceId) {
      throw new CaptureConflict("This capture is no longer current.");
    }
  }
  private resetBuffer() { this.entries = []; this.chars = 0; this.pending = []; this.pendingChars = 0; }
  clear(identity: CaptureIdentity) {
    this.requireIdentity(identity);
    this.parser?.flush(); this.parser?.reset();
    this.resetBuffer();
    this.state.clearedThroughSeq = this.state.lastSeq; this.changed(); return this.snapshot();
  }
  private endCapture() {
    ++this.epoch;
    clearTimeout(this.pollTimer); clearTimeout(this.flushTimer);
    this.parser = undefined;
    this.processes.clear(); this.state.pids = [];
  }
  private cleanUp() {
    return this.cleanup ??= this.commands.stopAll().finally(() => { this.cleanup = undefined; });
  }
  async stop(identity: CaptureIdentity) {
    this.requireIdentity(identity);
    if (this.state.status === "stopping") await this.cleanup;
    else if (this.state.status !== "idle") {
      if (this.state.status !== "error") { this.parser?.flush(); this.endCapture(); }
      const epoch = this.epoch;
      this.state.status = "stopping"; this.state.message = "Stopping capture…"; this.changed();
      await this.cleanUp();
      if (!this.closed && epoch === this.epoch && this.state.status === "stopping") {
        this.state.status = "idle"; this.state.message = "Capture stopped."; this.changed();
      }
    }
    return this.snapshot();
  }
  async start(target: { serial: unknown; packageName: unknown }) {
    if (this.closed) throw new SafeError("The service has stopped.");
    if (this.state.status === "error") throw new CaptureConflict("Stop the failed capture before starting again.");
    if (this.validating || this.cleanup || this.state.status !== "idle") {
      throw new CaptureConflict("A capture is already active or stopping.");
    }
    const selected = { serial: serial(target.serial), packageName: packageName(target.packageName) };
    this.validating = true;
    let source: Source;
    try { source = { ...selected, ...await this.options.captureSource(selected) }; }
    finally { this.validating = false; }
    if (this.closed) throw new SafeError("The service has stopped.");
    const epoch = ++this.epoch;
    this.resetBuffer();
    Object.assign(this.state, selected, {
      runId: this.state.runId + 1, status: "starting", pids: [], message: WAITING,
      lastSeq: 0, clearedThroughSeq: 0, dropped: { buffer: 0, delivery: 0, truncated: 0 },
    });
    this.changed();
    try {
      if (source.transportId) {
        const pid = await this.commands.simulatorPid(source.file, source.transportId);
        if (epoch !== this.epoch) return this.snapshot();
        await this.options.verifySimulatorCapture(source, source.file, source.transportId);
        if (epoch !== this.epoch) return this.snapshot();
        this.processes = new Map([[pid, source.packageName]]);
        this.state.pids = [pid]; this.state.message = "Capture started. Stop and Start capture after the simulator app restarts.";
      } else await this.poll(source, epoch);
      if (epoch !== this.epoch) return this.snapshot();
      const child = this.commands.spawn(source.file, [source.transportId ? "-t" : "-s", source.transportId ?? source.serial, "logcat", "-v", "threadtime", "-T", "1"]);
      const parser = new ThreadtimeParser(pid => this.processes.has(pid), entry => this.append(entry, epoch), pid => this.processes.get(pid));
      this.parser = parser;
      child.stdout.on("data", (chunk: Buffer) => { if (epoch === this.epoch) parser.write(chunk); });
      child.stderr.resume();
      child.once("error", () => { void this.fail(epoch, "Could not start adb."); });
      child.once("close", () => {
        if (epoch !== this.epoch) return;
        parser.end();
        void this.fail(epoch, "Logcat reading stopped. Check the connection and restart capture.");
      });
      this.state.status = "running"; this.changed();
      const flush = () => { if (epoch !== this.epoch) return; parser.flush(); this.flushTimer = setTimeout(flush, 200); };
      this.flushTimer = setTimeout(flush, 200);
      if (!source.transportId) this.schedulePoll(source, epoch);
    } catch (error) { await this.fail(epoch, this.processFailure(error)); }
    return this.snapshot();
  }
  private async poll(source: Source, epoch: number) {
    const args = ["-s", source.serial, "shell", "ps"];
    let processes: Map<number, string | undefined>;
    try { processes = parseProcesses(await this.commands.run(source.file, [...args, "-A"]), source.packageName); }
    catch {
      if (epoch !== this.epoch) return;
      this.state.pids = []; this.processes.clear(); this.changed();
      // Некоторые старые версии Android не поддерживают -A.
      processes = parseProcesses(await this.commands.run(source.file, args), source.packageName);
    }
    if (epoch !== this.epoch) return;
    const pids = [...processes.keys()];
    const message = processes.size ? "Capture started." : WAITING;
    const changed = message !== this.state.message || pids.length !== this.state.pids.length || pids.some((pid, i) => pid !== this.state.pids[i]);
    this.processes = processes;
    this.state.pids = pids; this.state.message = message;
    if (changed) this.changed();
  }
  private schedulePoll(source: Source, epoch: number) {
    this.pollTimer = setTimeout(async () => {
      if (epoch !== this.epoch) return;
      try { await this.poll(source, epoch); if (epoch === this.epoch) this.schedulePoll(source, epoch); }
      catch (error) { await this.fail(epoch, this.processFailure(error)); }
    }, this.options.pollMs ?? 1000);
  }
  private processFailure(error: unknown) { return error instanceof SafeError ? error.message : "Could not get device processes."; }
  private async fail(epoch: number, message: string) {
    if (epoch !== this.epoch) return;
    this.parser?.flush(); this.endCapture();
    this.state.status = "error"; this.state.message = message; this.changed();
    await this.cleanUp();
  }
  async shutdown() { this.closed = true; this.endCapture(); clearTimeout(this.eventTimer); await this.cleanUp(); }
}
