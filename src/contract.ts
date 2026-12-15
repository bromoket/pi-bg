export type TaskId = string; // "bg<N>", N monotonic per session
export type TaskState = "foreground" | "background" | "exited" | "killed" | "timed_out" | "spawn_failed";
export type TerminalState = Exclude<TaskState, "foreground" | "background">;
export type HandoffReason = "requested" | "bg_timeout" | "user";
export type KillCause = "bg_kill" | "command" | "shutdown" | "turn_abort"; // bg_kill = the bg_kill tool, command = /bg kill, shutdown = session end, turn_abort = Esc while foreground
export type NotifyLevel = "off" | "error" | "done";
export type NotifyStatus = "none" | "pending" | "sent" | "acked" | "suppressed";
export type StreamName = "combined" | "stdout" | "stderr";

export interface TaskSpec {
  command: string;
  cwd: string;
  label?: string;
  hardTimeoutMs: number | null;   // bash `timeout`, ms from start, null = none
  bgTimeoutMs: number | null;     // effective bg_timeout, ms; null or 0 = never auto-handoff
  notify: NotifyLevel;
  startInBackground: boolean;     // newTask() then yields state "background", handoffReason "requested"
  stdin?: boolean;                // true: the program gets a writable stdin (bg_write); absent or false: stdin is closed (reads see EOF)
  adopted?: Adopted;              // set when the task wraps a leftover process of an earlier task (issue #46) instead of a command pi-bg started
  toolCallId?: string;
}

/**
 * A process that outlived its task (issue #40). Identified by `pid` plus `start` (the process start time as the platform reports it,
 * an opaque string): a later step that acts on it must re-check both, so a reused pid is refused (the read and the signal stay two steps, a residual race).
 * `group`: still in the task's process group (a job started with `&`; it keeps writing to the task's log). `escaped`: left the group
 * (setsid, daemon); it survives bg_kill and shutdown.
 */
export interface Leftover {
  pid: number;
  start: string;
  pgid: number;
  kind: "group" | "escaped";
  command: string;                // args, cut at 200 chars
}

/**
 * Marks a task created by bg_adopt (issue #46). pi-bg is not the process's parent, so the exit code is unknown and exit is detected by watching pid and start time.
 * `output` "log": the process was in the original task's process group and the task reads that task's log (`from`); "unavailable": it left the group, pi-bg has no stream to read.
 */
export interface Adopted {
  from: TaskId;
  output: "log" | "unavailable";
}

export interface Task {
  id: TaskId;
  spec: TaskSpec;
  state: TaskState;
  startedAt: number;              // clock ms
  handoffAt?: number;
  handoffReason?: HandoffReason;
  endedAt?: number;
  exitCode?: number | null;
  signal?: string | null;
  killCause?: KillCause;          // set by kill_requested; the following exit makes state "killed"
  hardTimeoutFired?: boolean;     // set by hard_timeout; the following exit makes state "timed_out"
  pid?: number;
  logPath?: string;
  logDegraded: boolean;
  totalBytes: number;
  notifyStatus: NotifyStatus;
  notifyRedelivered: boolean;
  error?: string;                 // spawn_failed cause
  leftovers?: Leftover[];         // processes still alive when the task ended; absent when none or when the scan was unavailable
}

export type TaskEvent =
  | { type: "handoff"; reason: HandoffReason; at: number }
  | { type: "output"; bytes: number; at: number }
  | { type: "pid"; pid: number }
  | { type: "log_path"; path: string }
  | { type: "kill_requested"; cause: KillCause; at: number }
  | { type: "hard_timeout"; at: number }
  | { type: "exit"; code: number | null; signal: string | null; at: number }
  | { type: "spawn_failed"; error: string; at: number }
  | { type: "log_degraded"; error: string }
  | { type: "leftovers"; leftovers: Leftover[] }
  | { type: "notify_status"; status: NotifyStatus };

export interface TaskSummary {
  id: TaskId; label?: string; command: string /* cut at 200 chars */; state: TaskState;
  startedAt: string /* ISO */; runtimeS: number; exitCode?: number | null; signal?: string | null;
  pid?: number; totalBytes: number; notify: NotifyLevel; notified: boolean; logPath?: string;
  logDegraded: boolean; lastLines?: string[]; leftovers?: Leftover[]; adopted?: Adopted;
}

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(h: TimerHandle): void;
}
export type TimerHandle = unknown;

// ---- process port ----
export interface RunSpec { command: string; cwd: string; env?: Record<string, string>; stdin?: boolean; }
export interface ExitInfo { code: number | null; signal: string | null; }
export type OutputSink = (chunk: Uint8Array, stream: "stdout" | "stderr" | "combined") => void;
export interface RunnerCapabilities { pid: boolean; splitStreams: boolean; gracefulTerm: boolean; }
/** Signals a handle can send, lowercase; the bg_kill wire values are the uppercase forms. */
export type KillSignal = "int" | "hup" | "term" | "quit" | "usr1" | "usr2" | "kill";
export interface ProcessHandle {
  pid?: number;
  exited: Promise<ExitInfo>;            // never rejects; spawn failure resolves via startError
  /** Optional. Resolves when the runner will deliver no more output to the sink: after `exited` it can stay pending while a job left in the group keeps writing (#47). Never rejects. Absent means output ends with `exited`. */
  drained?: Promise<void>;
  /** Present only when the process was started with `RunSpec.stdin`. Writes `data`; `eof` then closes stdin. Returns `{ error }` (the cause) when stdin cannot take the write: already closed, or the program closed it. */
  writeStdin?(data: Uint8Array, eof: boolean): { error: string } | undefined;
  /** Adopted processes only (issue #46): re-reads the process; `unknown` means it could not be read, so `kill` would send nothing. */
  probe?(): "same" | "gone" | "reused" | "unknown";
  kill(signal: KillSignal): void;       // idempotent; sends the signal to the group and the RUNNER escalates to "kill" after its termGraceMs (except for "kill" itself); every signal acts as "kill" if !gracefulTerm
}
export interface ProcessRunner {
  readonly capabilities: RunnerCapabilities;
  start(spec: RunSpec, sink: OutputSink): ProcessHandle | { startError: string };
}

// ---- log port ----
export interface LogReadResult { bytes: Uint8Array; nextOffset: number; totalBytes: number; }
export interface LogWriter { write(chunk: Uint8Array, stream: StreamName): void; close(): Promise<void>; readonly path: string; readonly degraded: string | null; }
export interface LogStore {
  open(id: TaskId): LogWriter | { error: string };
  read(id: TaskId, stream: StreamName, offset: number, maxBytes: number): Promise<LogReadResult | { error: string }>;
  gc(olderThanMs: number): Promise<{ removed: string[] }>;
}

// ---- tail (src/core/tail.ts) ----
export interface TailBuffer {
  push(chunk: Uint8Array): void;
  lines(n: number): string[];           // last n complete lines, display-normalized
  partial(): string;                    // current unterminated line
  lastLine(): string | undefined;
  totalBytes(): number;
  totalLines(): number;                 // complete lines ever pushed (monotonic, counts evicted lines)
}

// ---- notification ----
export type NotificationItem =
  | { cause?: never; task: TaskSummary; tail: string[] }
  | { cause: "operator_stop"; task: { id: TaskId; state: "killed" }; tail: [] };
export interface NotificationBatch { items: NotificationItem[]; redelivery: boolean; }
export interface NotificationSink {
  send(batch: NotificationBatch, opts: { deliverAs: "steer" | "followUp" | "nextTurn"; triggerTurn: boolean }): void;
}

// ---- wait ----
export type WaitReason = "finished" | "timeout" | "user_message" | "aborted" | "no_tasks";
export interface WaitRequest { ids?: TaskId[]; mode: "any" | "all"; timeoutMs: number; }
export interface WaitResult { reason: WaitReason; waitedMs: number; tasks: Task[]; }  // glue maps tasks to TaskSummary for the wire

// ---- ui port ----
export interface SessionOverrides { bgTimeoutSeconds?: number; notifyLevel?: NotifyLevel; }   // in memory, set by /bg timeout|notify
export interface UiSink {
  refresh(): void;
  notify(msg: string, level: "info" | "warning" | "error"): void;
  /** Highlights (or not) the footer "N shells" item while the shells panel focus is on it. */
  setFooterFocus(focused: boolean): void;
}

// ---- config ----
export interface BgConfig {
  enabled: boolean;               // false (--no-bg): bash passes through, bg_* tools answer inactive
  bgTimeoutSeconds: number;       // merged value of the config layers; per-call and session overrides are applied on top
  notify: { default: NotifyLevel; delivery: "steer" | "followUp" | "nextTurn"; wake: boolean; batchMs: number };
  key: string; hintAfterMs: number;
  wait: { defaultTimeoutSeconds: number; maxTimeoutSeconds: number };
  /** maxTotalLogBytes: budget for all logs under the log directory, 0 = none. */
  output: { tailLines: number; maxBytes: number; ringBytes: number; maxLogBytes: number; maxTotalLogBytes: number; logRetentionDays: number; logDir: string | null };
  maxRunningTasks: number;
  /** Process-table reads for leftover reporting that may time out in a row before pi-bg warns that the table cannot be read (#62). */
  leftoverScanMisses: number;
  /** After this long a process-table read that has not settled is abandoned, so the next read can start (#62). */
  leftoverScanAbandonMs: number;
  kill: { termGraceMs: number };
  lifecycle: { keepOnReload: boolean };
  /** What happens to a leftover process nobody adopted when its adoption window closes (issue #46): `report` leaves it running (default), `stop` sends TERM, waits kill.termGraceMs, then KILL. */
  leftovers: "report" | "stop";
}

// ---- monitor (src/core/monitor-policy.ts) ----
/** One monitor message: new output lines of a task. `stopped` names why the monitor ended with this message; absent while it keeps watching. */
export interface MonitorBatch {
  id: TaskId;
  lines: string[];
  /** Lines of this window that were not included (over the per-message line limit). */
  omitted: number;
  stopped?: "max_notifications" | "task_ended";
  maxNotifications: number;
}
export interface MonitorSink {
  send(batch: MonitorBatch, opts: { deliverAs: "steer" | "followUp" | "nextTurn"; triggerTurn: boolean }): void;
}
