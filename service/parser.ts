import { StringDecoder } from "node:string_decoder";
import { LIMITS, type LogEntry, type Level } from "../shared/logcat-protocol";

export class ThreadtimeParser {
  private decoder = new StringDecoder("utf8");
  private line = "";
  private overflow = false;
  private pending: Omit<LogEntry, "seq" | "runId"> | undefined;
  private context: Omit<LogEntry, "seq" | "runId" | "text" | "truncated"> | undefined;
  constructor(private accept: (pid: number) => boolean, private emit: (entry: Omit<LogEntry, "seq" | "runId">) => void, private processName: (pid: number) => string | undefined = () => undefined) {}
  write(chunk: Buffer | string) {
    const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    for (const char of text) {
      if (char === "\n") this.consume();
      else if (this.line.length < LIMITS.entryChars) this.line += char;
      else this.overflow = true;
    }
  }
  private consume() {
    const line = this.line.replace(/\r$/, "");
    const match = /^(\d\d-\d\d\s+\d\d:\d\d:\d\d\.\d+)\s+(\d+)\s+(\d+)\s+([VDIWEFA])\s+(.+?)\s*:\s?(.*)$/.exec(line);
    if (match) {
      this.flush();
      this.context = undefined;
      const pid = Number(match[2]);
      const tid = Number(match[3]);
      const accepted = Number.isSafeInteger(tid) && this.accept(pid);
      const processName = accepted ? this.processName(pid) : undefined;
      if (accepted) this.pending = {
        time: match[1]!, pid, tid,
        ...(processName !== undefined && processName.length <= LIMITS.processNameChars ? { processName } : {}),
        level: (match[4] === "A" ? "F" : match[4]) as Level,
        tag: match[5]!.slice(0, 256), text: match[6]!, truncated: this.overflow || match[5]!.length > 256,
      };
      if (this.pending) {
        const { time, pid, tid, level, tag, processName } = this.pending;
        this.context = { time, pid, tid, level, tag, ...(processName !== undefined ? { processName } : {}) };
      }
    } else if (!line.startsWith("---------")) {
      if (this.pending) {
        const combined = this.pending.text + "\n" + line;
        this.pending.text = combined.slice(0, LIMITS.entryChars);
        this.pending.truncated ||= this.overflow || combined.length > LIMITS.entryChars;
      } else if (this.context && this.accept(this.context.pid)) {
        this.pending = { ...this.context, text: line.slice(0, LIMITS.entryChars), truncated: this.overflow || line.length > LIMITS.entryChars };
      }
    }
    this.line = ""; this.overflow = false;
  }
  flush() { if (this.pending) { const entry = this.pending; this.pending = undefined; this.emit(entry); } }
  reset() { this.decoder = new StringDecoder("utf8"); this.line = ""; this.overflow = false; this.pending = undefined; this.context = undefined; }
  end() { this.write(this.decoder.end()); if (this.line || this.overflow) this.consume(); this.flush(); }
}

export function parseProcesses(output: string, packageName: string): Map<number, string | undefined> {
  const lines = output.trim().split(/\r?\n/);
  const header = lines.shift()?.trim().split(/\s+/) ?? [];
  const pid = header.indexOf("PID");
  const name = header.findIndex(value => ["NAME", "CMD", "CMDLINE", "COMMAND", "ARGS"].includes(value));
  if (pid < 0 || name < 0) throw new Error("ps header");
  const processes = new Map<number, string | undefined>();
  for (const line of lines) {
    const fields = line.trim().split(/\s+/);
    const processName = fields[name] ?? "";
    const value = Number(fields[pid]);
    if ((processName === packageName || processName.startsWith(packageName + ":")) && Number.isSafeInteger(value) && value > 0 && !processes.has(value)) {
      processes.set(value, processName.length <= LIMITS.processNameChars ? processName : undefined);
    }
    if (processes.size > 1024) throw new Error("ps process limit");
  }
  return new Map([...processes].sort(([a], [b]) => a - b));
}
