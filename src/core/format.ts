// Text templates for every message pi-bg shows to the model or the user (DESIGN sections 5, 13, 14).
// Pure: strings in, strings out. Imports only ../contract (core import rule, TODO section 0).
// Failure texts always name the cause and the action.

import type {
  HandoffReason,
  Leftover,
  MonitorBatch,
  NotificationBatch,
  NotifyLevel,
  StreamName,
  Task,
  TaskId,
  TaskState,
  TaskSummary,
  WaitReason,
} from "../contract.js";

/** For a model that is not offered bg_monitor and whose task notices arrive with the next user prompt (src/pilot.ts). */
export const NEXT_TURN_BASH_GUIDELINES: string[] = [
  "Background anything that may run long or near its timeout (builds, tests, servers, installs) so it keeps running while you continue and its output stays in a log, not your context. Use run_in_background true; a foreground command still running at the handoff time moves to the background by itself, unkilled.",
  "When a background task ends, a notice with its result reaches you with the next user prompt; it does not start a turn. Never sleep or poll: call bg_wait when you need a task's result before you continue.",
  "Check, read, stop and wait for tasks by id (e.g. bg3) with bg_status, bg_output, bg_kill and bg_wait.",
];

export const BASH_GUIDELINES: string[] = [
  "Background anything that may run long or near its timeout (builds, tests, servers, installs) so it keeps running while you continue and its output stays in a log, not your context. Use run_in_background true; a foreground command still running at the handoff time moves to the background by itself, unkilled.",
  "You are notified when a task ends, so never sleep or poll. If you're only waiting on a task, end your turn (the notification wakes you) or call bg_wait.",
  "Check, read, stop and wait for tasks by id (e.g. bg3) with bg_status, bg_output, bg_kill and bg_wait.",
  "To wait for specific output (a ready message, an error) instead of polling bg_output, call bg_monitor on the task with a grep: matching new lines arrive as notifications.",
];

export interface OutputResult {
  id: TaskId;
  state: TaskState;
  exitCode?: number | null;
  output: string;
  returnedBytes: number;
  totalBytes: number;
  nextCursor: number;
  truncated: boolean;
  stream: StreamName;
  logPath?: string;
}

export interface KillResult {
  killed: TaskId[];
  alreadyFinished: TaskId[];
  failed: { id: TaskId; error: string }[];
}

export type FailureCode =
  | "unknown_id"
  | "stale_id"
  | "spawn_failed"
  | "task_limit"
  | "kill_failed"
  | "log_degraded"
  | "bad_grep"
  | "bad_override"
  | "bash_owned"
  | "inactive"
  | "unsupported_platform"
  | "wait_none"
  | "wait_timeout"
  | "kill_args"
  | "signal_failed"
  | "kill_unverifiable"
  | "kill_signal_unsupported"
  | "adopt_no_output"
  | "adopt_unavailable"
  | "adopt_unknown_pid"
  | "adopt_already"
  | "adopt_window_closed"
  | "adopt_gone"
  | "adopt_reused"
  | "adopt_unverifiable"
  | "leftover_unverified"
  | "write_no_stdin"
  | "write_finished"
  | "write_too_large"
  | "write_failed"
  | "monitor_ended"
  | "stream_unsupported"
  | "notify_failed"
  | "listener_failed"
  | "handoff_missing"
  | "shutdown_timeout"
  | "disabled"
  | "bash_inactive"
  | "kill_no_handle"
  | "kill_not_exited"
  | "config_unreadable"
  | "config_bad_json"
  | "log_cleanup_failed"
  | "process_scan_failed";

/** Label shown above a redelivered notification in the collapsed renderer. */
export const REDELIVERY_LABEL = "(sent again)";

const MAX_HANDOFF_TAIL_LINES = 20;
const UNKNOWN = "unknown";

// Placeholder lookup. A missing value renders as "unknown" so a formatter never throws.
function v(ctx: Record<string, string | number>, key: string): string {
  const value = ctx[key];
  return value === undefined ? UNKNOWN : String(value);
}

export function formatRuntime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max - 3) + "...";
}

function exitText(t: TaskSummary): string {
  if (t.state === "background" || t.state === "foreground") return "running";
  if (t.state === "spawn_failed") return "failed to start";
  if (t.state === "killed") return "killed";
  if (t.state === "timed_out") return "timed out (hard timeout)";
  if (t.exitCode !== undefined && t.exitCode !== null) return `exited with code ${t.exitCode}`;
  if (t.signal) return `exited on signal ${t.signal}`;
  if (t.adopted) return "exited (exit code unknown: pi-bg adopted the process and is not its parent)";
  return "exited";
}

/**
 * Report of processes that outlived a task (issue #40); empty string when there are none. With the task's `id` the action also names bg_adopt (issue #46),
 * which works until the end of the agent's next turn after the report.
 */
export function leftoversText(list: Leftover[] | undefined, id?: TaskId): string {
  if (!list || list.length === 0) return "";
  const lines = list.map((l) => `  pid ${l.pid} (${l.kind}): ${truncate(l.command, 80)}`);
  // One legend per kind present instead of the explanation on every pid (#52).
  const legend = [
    list.some((l) => l.kind === "group") ? "group: still in the task's process group, killed at session end" : "",
    list.some((l) => l.kind === "escaped") ? "escaped: left the process group, survives bg_kill and shutdown" : "",
  ].filter((x) => x !== "").join("; ");
  const adopt = id === undefined ? "" : `adopt one as a background task with bg_adopt (id ${id} and the pid) until the end of your next turn, or `;
  return `${list.length} process(es) outlived the task (${legend}):\n${lines.join("\n")}\nAction: ${adopt}stop them with kill <pid> if unwanted.`;
}

/** Operator notice after the `stop` policy ended unadopted leftovers (issue #46). */
export function leftoversStoppedText(id: TaskId, done: { pid: number; outcome: "stopped" | "killed" }[]): string {
  const list = done.map((d) => `pid ${d.pid}${d.outcome === "killed" ? " (needed SIGKILL)" : ""}`).join(", ");
  return `Stopped ${done.length} process(es) left by ${id} that nobody adopted (leftovers is stop): ${list}.`;
}

/** Where an adopted `&` job's later output goes (own-spawn keeps a finished task's pipes while its group lives, #47). One text for the tool description, results and status. */
export const ADOPT_LOG_CAVEAT =
  "What the job prints afterwards keeps being appended to that log (within the log size limit) while it holds the original task's stdout or stderr; a job that redirects its output elsewhere or closes it writes there instead.";

/** Result of a successful bg_adopt. */
export function adoptText(r: { id: TaskId; from: TaskId; pid: number; output: "log" | "unavailable"; logPath?: string }): string {
  const out =
    r.output === "log"
      ? `Output: bg_output on ${r.id} reads ${r.from}'s log${r.logPath ? ` (${r.logPath})` : ""}, which holds what ${r.from} printed so far. ${ADOPT_LOG_CAVEAT}`
      : "Output: unavailable, because the process left the task's process group and pi-bg has no stream to read.";
  return `Adopted pid ${r.pid} of ${r.from} as ${r.id}. It runs in the background: check it with bg_status, stop it with bg_kill (SIGTERM, then SIGKILL after the grace period); pi-bg also stops it at session end. Its exit is detected by watching the pid, so the exit code will be unknown.\n${out}`;
}

/** Status line of an adopted task: where its output comes from, and that the exit code is unknown. */
function adoptedNote(t: TaskSummary): string {
  const a = t.adopted!;
  return a.output === "log"
    ? `Adopted from ${a.from}; bg_output reads ${a.from}'s log. ${ADOPT_LOG_CAVEAT} Exit code unknown (pi-bg is not the parent).`
    : `Adopted from ${a.from}; output unavailable (it left the process group, so pi-bg has no stream to read). Exit code unknown (pi-bg is not the parent).`;
}

function notifyText(level: NotifyLevel): string {
  return level;
}

/**
 * Result text of a handed-off bash command. `first` is true for the session's first handoff: only that one carries the follow-up reminder (tool names,
 * working directory), and a requested handoff after it is one line plus any output (#52). A bg_timeout or ctrl+b handoff always says the process was not killed.
 */
export function handoffText(t: Task, tail: string[], reason: HandoffReason, first = true): string {
  const seconds = Math.round(((t.handoffAt ?? t.startedAt) - t.startedAt) / 1000);
  const notice =
    t.spec.notify === "off"
      ? "Notifications are off for it; check with bg_status or bg_wait."
      : `You will be notified when it ends (notify=${notifyText(t.spec.notify)}).`;
  const head =
    reason === "bg_timeout"
      ? `Still running after ${seconds}s, so it was moved to the background as ${t.id}. It was not killed. ${notice}`
      : reason === "user"
        ? `The user moved it to the background with ctrl+b, so ${t.id} is running in the background. It was not killed. ${notice}`
        : first
          ? `${t.id} is running in the background. ${notice}`
          : `${t.id} started in the background (notify=${notifyText(t.spec.notify)}).`;
  const shown = tail.slice(-MAX_HANDOFF_TAIL_LINES);
  const tailBlock = shown.length > 0 ? `Last ${shown.length} lines:\n${shown.join("\n")}` : "";
  const log = t.logPath ? `Log: ${t.logPath}.` : "";
  return [
    head,
    tailBlock,
    log,
    first ? `Use bg_wait, bg_output or bg_kill with id ${t.id}. Note: changes the command makes to its working directory do not carry over.` : "",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

/** Key label to show: under tmux or herdr the first ctrl+b is taken as the multiplexer prefix, so it is pressed twice. */
export function keyLabel(key: string, inMultiplexer: boolean): string {
  return inMultiplexer && key.toLowerCase() === "ctrl+b" ? "ctrl+b ctrl+b" : key;
}

/** Hint line for a movable foreground command; `countdownS` is the time left until the automatic handoff, when one is planned. */
export function moveHintText(key: string, countdownS?: number): string {
  const now = `${key} to background now`;
  return countdownS === undefined ? now : `moves to background in ${formatRuntime(Math.max(0, countdownS))} (${now})`;
}

/** True when tmux or herdr is the host terminal (their env markers are set). */
export function inMultiplexer(env: Record<string, string | undefined>): boolean {
  return Boolean(env.TMUX || env.HERDR_ENV);
}

export function footerText(running: number): string | undefined {
  return running > 0 ? `${running} ${running === 1 ? "shell" : "shells"}` : undefined;
}

export function bgCommandText(
  sub: "help" | "list" | "tail" | "kill" | "timeout" | "notify" | "move",
  ctx: Record<string, string | number>,
): string {
  switch (sub) {
    case "help":
      return [
        "/bg lists background tasks.",
        "/bg tail <id> shows the last lines of a task.",
        "/bg kill <id|all> stops a task or all running tasks.",
        "/bg timeout <seconds> sets the automatic handoff time for this session (not saved).",
        "/bg notify <off|error|done> sets the notification level for this session (not saved).",
        "/bg move moves the running foreground commands to the background.",
      ].join("\n");
    case "list": {
      const count = Number(ctx.count ?? 0);
      return count === 0
        ? "No background tasks in this session."
        : `${count} background task(s) in this session. Use /bg tail <id> for output, or bg_status for details.`;
    }
    case "tail":
      return `Showing the end of ${v(ctx, "id")}. Use bg_output with id ${v(ctx, "id")} to read more.`;
    case "kill": {
      const count = Number(ctx.count ?? 0);
      return count === 0
        ? "No running background task to kill. Use /bg to list tasks."
        : `Killed ${count} background task(s).`;
    }
    case "timeout": {
      const seconds = Number(ctx.seconds ?? 0);
      return seconds === 0
        ? "Automatic handoff is off for new commands in this session (not saved)."
        : `Commands now move to the background after ${seconds}s in this session (not saved).`;
    }
    case "notify":
      return `Notification level for new tasks is now ${v(ctx, "level")} in this session (not saved).`;
    case "move": {
      const count = Number(ctx.count ?? 0);
      return count === 0
        ? "No foreground command to move to the background."
        : `Moved ${count} command(s) to the background.`;
    }
  }
}

/** Paging facts of a bg_status list call: `total` tasks match the filter; `hiddenFinished` finished tasks were filtered out. */
export interface StatusPage {
  total: number;
  offset: number;
  hiddenFinished: number;
}

function pageNote(shown: number, page: StatusPage): string {
  const notes: string[] = [];
  if (page.total > 0 && (page.offset > 0 || shown < page.total)) {
    const end = page.offset + shown;
    notes.push(`Showing ${page.offset + 1}-${end} of ${page.total}.${end < page.total ? ` Use offset ${end} for the next page.` : ""}`);
  }
  if (page.hiddenFinished > 0) notes.push(`${page.hiddenFinished} finished task(s) hidden; pass include_finished true to list them.`);
  return notes.join(" ");
}

/** `adoptHint` false: leftover reports do not suggest bg_adopt (the model is not offered it). */
export interface TextOptions { adoptHint?: boolean }

export function summaryText(list: TaskSummary[], detailTail?: string[], page?: StatusPage, opts: TextOptions = {}): string {
  if (list.length === 0) {
    const none = page && page.total > 0 ? `No tasks at offset ${page.offset}.` : page && page.hiddenFinished > 0 ? "No background task is running." : "No background tasks in this session. Start one with bash and run_in_background true.";
    const note = page ? pageNote(0, page) : "";
    return note ? `${none} ${note}` : none;
  }
  if (list.length === 1 && detailTail !== undefined) {
    const t = list[0];
    const head = [
      `${t.id}${t.label ? ` (${t.label})` : ""}: ${exitText(t)}, runtime ${formatRuntime(t.runtimeS)}, ${t.totalBytes} bytes.`,
      `Command: ${t.command}`,
      `Notification: ${t.notify}, ${t.notified ? "already reported" : "not yet reported"}.`,
    ];
    if (t.pid !== undefined) head.push(`pid ${t.pid}.`);
    if (t.logPath) head.push(`Log: ${t.logPath}.`);
    if (t.logDegraded) head.push("Log writing failed; the output below is the in-memory tail only.");
    if (t.leftovers) head.push(leftoversText(t.leftovers, opts.adoptHint === false ? undefined : t.id));
    if (t.adopted) head.push(adoptedNote(t));
    const body = detailTail.length > 0 ? detailTail.join("\n") : "No output yet.";
    return `${head.join("\n")}\n${body}`;
  }
  const rows = [["id", "state", "runtime", "exit", "notify", "label or command"]];
  for (const t of list) {
    rows.push([
      t.id,
      t.leftovers?.length ? `${t.state} (+${t.leftovers.length} left)` : t.state,
      formatRuntime(t.runtimeS),
      t.exitCode !== undefined && t.exitCode !== null ? String(t.exitCode) : t.signal ? t.signal : "-",
      t.notify,
      truncate(t.label ?? t.command, 60),
    ]);
  }
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  const table = rows.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]))).join("  ").trimEnd()).join("\n");
  const note = page ? pageNote(list.length, page) : "";
  return note ? `${table}\n${note}` : table;
}

export function outputText(r: OutputResult): string {
  const exit = r.exitCode !== undefined && r.exitCode !== null ? `, exit code ${r.exitCode}` : "";
  const head = `${r.id} ${r.state}${exit}. Stream ${r.stream}: returned ${r.returnedBytes} of ${r.totalBytes} bytes, next cursor ${r.nextCursor}.`;
  const body = r.output.length > 0 ? r.output : "(no output in this range)";
  const notes: string[] = [];
  if (r.truncated) notes.push(`Output was cut at max_bytes. Call bg_output with since ${r.nextCursor} for the rest.`);
  if (r.truncated && r.logPath) notes.push(`Log: ${r.logPath}.`); // only where the agent may want the file; the result's log_path always has it
  return [head, body, ...notes].join("\n");
}

const NO_TASKS_TEXT =
  "No background task is running, so there was nothing to wait for. Action: start a command with run_in_background, or use bg_status to see finished tasks.";
const TIMEOUT_TEXT = (s: number): string =>
  `The wait timed out after ${s}s with tasks still running. Action: call bg_wait again, or use bg_status to check progress.`;
const WAIT_TEXT: Record<Exclude<WaitReason, "finished" | "user_message">, (waitedS: number) => string> = {
  timeout: TIMEOUT_TEXT,
  aborted: (s) => `The wait was cancelled after ${s}s. Background tasks keep running.`,
  no_tasks: () => NO_TASKS_TEXT,
};

export function waitText(r: { reason: WaitReason; waitedS: number; tasks: TaskSummary[] }): string {
  let head: string;
  if (r.reason === "finished") {
    head = `Wait finished after ${r.waitedS}s.`;
  } else if (r.reason === "user_message") {
    head = `The wait ended after ${r.waitedS}s because the user sent a message. Read the user's message first; the tasks below are still listed.`;
  } else {
    head = WAIT_TEXT[r.reason](r.waitedS);
  }
  const lines = r.tasks.map((t) => {
    const tail = t.lastLines && t.lastLines.length > 0 ? "\n" + t.lastLines.map((l) => `    ${l}`).join("\n") : "";
    // A task whose notification was already sent: its output is in that message, so it is not repeated here (#52).
    const seen = t.notified && t.lastLines === undefined && t.state !== "background" && t.state !== "foreground" ? " (output in its notification)" : "";
    return `- ${t.id}${t.label ? ` (${t.label})` : ""}: ${exitText(t)}, runtime ${formatRuntime(t.runtimeS)}${seen}${tail}`;
  });
  return [head, ...lines].join("\n");
}

export function writeText(r: { id: TaskId; bytes: number; eof: boolean }): string {
  return `Wrote ${r.bytes} bytes to the stdin of ${r.id}.${r.eof ? " Closed stdin (end of input)." : ""}`;
}

/** Result text of a bg_monitor call that starts (or replaces) a monitor. */
export function monitorStartText(r: { id: TaskId; grep?: string; maxNotifications: number; replaced: boolean }): string {
  const what = r.grep === undefined ? "every new output line" : `new output lines matching /${r.grep}/`;
  const replaced = r.replaced ? ` It replaced the monitor already active on ${r.id}.` : "";
  return `Monitoring ${r.id}: ${what} (at most ${r.maxNotifications} notifications).${replaced}`; // the caveats are in the tool description
}

/** Result text of a bg_monitor call with stop true. */
export function monitorStopText(r: { id: TaskId; wasActive: boolean }): string {
  return r.wasActive ? `Stopped the monitor on ${r.id}.` : `No monitor was active on ${r.id}, so nothing was stopped.`;
}

/** Message text of new monitored lines. */
export function monitorText(b: MonitorBatch): string {
  const lines = b.lines.map((l) => `    ${l}`).join("\n");
  const parts = [`Monitor ${b.id}: ${b.lines.length} new line${b.lines.length === 1 ? "" : "s"}:`, lines];
  if (b.omitted > 0) parts.push(`${b.omitted} more matching lines; read them with bg_output.`);
  if (b.stopped === "max_notifications") {
    parts.push(`The monitor stopped after ${b.maxNotifications} notifications. Action: call bg_monitor again with id ${b.id} to continue.`);
  } else if (b.stopped === "task_ended") {
    parts.push(`${b.id} has ended, so the monitor stopped.`);
  }
  return parts.join("\n");
}

export function killText(r: KillResult): string {
  const lines: string[] = [];
  if (r.killed.length > 0) lines.push(`Killed: ${r.killed.join(", ")}.`);
  if (r.alreadyFinished.length > 0) {
    lines.push(`Already finished, nothing to kill: ${r.alreadyFinished.join(", ")}.`);
  }
  for (const f of r.failed) {
    lines.push(
      `Could not stop ${f.id}: ${f.error}. The process group could not be signalled. Action: kill its pid manually, or check with bg_status whether it is still running.`,
    );
  }
  return lines.length > 0 ? lines.join("\n") : "No task was killed.";
}

function outcomeText(t: TaskSummary): string {
  if (t.state === "background" || t.state === "foreground") return "is still running";
  if (t.state === "killed") return "was killed";
  return exitText(t);
}

export function notificationText(b: NotificationBatch, opts: TextOptions = {}): string {
  const head = b.redelivery
    ? "Background task notification (sent again because the previous delivery was interrupted):"
    : "Background task notification:";
  const blocks = b.items.map((item) => {
    if (item.cause === "operator_stop") return `${item.task.id} was stopped by the operator.`;
    const t = item.task;
    const name = t.label ? `${t.id} (${t.label})` : t.id;
    const line = `${name} ${outcomeText(t)} after ${formatRuntime(t.runtimeS)}.`;
    const tail = item.tail.length > 0 ? item.tail.map((l) => `    ${l}`).join("\n") : "    (no output)";
    const log = t.logPath ? `\nLog: ${t.logPath}.` : "";
    const left = leftoversText(t.leftovers, opts.adoptHint === false ? undefined : t.id);
    return `${line}\n${tail}${left ? `\n${left}` : ""}${log}`;
  });
  return [head, ...blocks].join("\n");
}

export function failure(code: FailureCode, ctx: Record<string, string | number>): string {
  switch (code) {
    case "process_scan_failed":
      return `Could not read the process table (${v(ctx, "cause")}), so processes that outlive a task are not reported (tasks run and are cleaned up as before). Action: for a missing or failing ps, install it and put it on PATH (on Linux /proc must be readable); for a timeout, look for processes that map and unmap memory heavily or an overloaded machine. pi-bg keeps reading, so leftovers are reported again once a read succeeds.`;
    case "unknown_id":
      return `No task ${v(ctx, "id")} in this session. Known: ${v(ctx, "known")}. Action: use bg_status with no id to list the tasks, then retry with a listed id.`;
    case "stale_id":
      return `${v(ctx, "id")} was started before this session was resumed or reloaded and was stopped when Pi exited. Action: start the command again.`;
    case "spawn_failed":
      return `Could not start the command in ${v(ctx, "cwd")} using ${v(ctx, "shell")}: ${v(ctx, "error")}. Action: check that the working directory exists and the shell is installed, then run the command again.`;
    case "task_limit":
      return `${v(ctx, "limit")} background tasks are running (limit maxRunningTasks). Action: kill one with bg_kill or wait for one to finish with bg_wait.`;
    case "kill_failed":
      // pid is omitted when unknown: "kill pid unknown" would be no action at all
      return `Could not stop ${v(ctx, "id")}: the process group could not be signalled (${v(ctx, "error")}). Action: ${ctx.pid === undefined ? "check whether it is still running with bg_status, then stop it manually" : `kill pid ${v(ctx, "pid")} manually, or check whether it is still running with bg_status`}.`;
    case "log_degraded":
      return `Writing the log for ${v(ctx, "id")} failed: ${v(ctx, "error")}. Only the in-memory tail (last ${v(ctx, "kib")} KiB) is complete. Action: free disk space, or set output.logDir in pi-bg.json, then start the command again.`;
    case "bad_grep":
      return `Invalid grep pattern ${v(ctx, "pattern")}: ${v(ctx, "error")}. Action: fix the regular expression (JavaScript syntax) and call ${ctx.tool === undefined ? "bg_output" : v(ctx, "tool")} again.`;
    case "bad_override": {
      const value = `'${v(ctx, "value")}'`;
      return v(ctx, "key") === "timeout"
        ? `${value} is not a valid timeout (a number of seconds, 0 disables). Action: run /bg timeout with a number of seconds, for example /bg timeout 30.`
        : `${value} is not a valid notify level (off, error, done). Action: run /bg notify with off, error, or done.`;
    }
    case "bash_owned":
      return `bash is registered by ${v(ctx, "owner")}, which took precedence; pi-bg cannot add run_in_background or ctrl+b. Action: remove the other bash override to use pi-bg.`;
    case "inactive":
      return `pi-bg is inactive: ${v(ctx, "reason")}. There are no background tasks. Action: ${v(ctx, "action")}.`;
    case "unsupported_platform":
      return `pi-bg is inactive on ${v(ctx, "platform")} in v1; the built-in bash is unchanged. Action: use Linux or macOS, or remove pi-bg from your Pi packages.`;
    case "wait_none":
      return NO_TASKS_TEXT;
    case "wait_timeout":
      return TIMEOUT_TEXT(Number(ctx.seconds ?? 0));
    case "kill_args":
      return Number(ctx.both) === 1
        ? "Give either id or all to bg_kill, not both. Action: call bg_kill with only id (one task) or only all true (every running task)."
        : "bg_kill needs exactly one of id or all. Action: call bg_kill with id set to a task id such as bg3, or with all true.";
    case "adopt_no_output":
      return `${v(ctx, "id")} was adopted after it left its task's process group, so pi-bg has no output for it. Action: read the program's own log file if it writes one, or use bg_status for its state.`;
    case "adopt_unavailable":
      return `Cannot adopt a process of ${v(ctx, "id")}: pi-bg cannot read process identities on this platform or the leftover scan is off. Action: stop the process with kill <pid> instead.`;
    case "adopt_unknown_pid":
      return `pid ${v(ctx, "pid")} was not reported as outliving ${v(ctx, "id")} (reported: ${v(ctx, "reported")}). Action: call bg_adopt with the id of the task whose report listed the pid, and a pid from that report; bg_status with that id shows it.`;
    case "adopt_already":
      return `pid ${v(ctx, "pid")} is already adopted${ctx.by === undefined ? "" : ` as ${v(ctx, "by")}`}. Action: use bg_status${ctx.by === undefined ? "" : ` with id ${v(ctx, "by")}`} to see it, or bg_kill to stop it.`;
    case "adopt_window_closed": {
      // how: "stopped" (the stop policy acted), "unshown" (policy stop, but the report never reached the agent, so nothing was stopped), "running" (policy report)
      const how = v(ctx, "how");
      const state =
        how === "stopped"
          ? "The leftovers setting is stop and the report had reached the agent, so the process was stopped."
          : how === "unshown"
            ? "The leftovers setting is stop, but the report had not reached the agent when the window closed, so nothing was stopped and the process may still be running."
            : "It was left running (leftovers is report).";
      return `The adoption window for pid ${v(ctx, "pid")} of ${v(ctx, "id")} has closed (it lasts until the end of the agent's next turn after the report, or 60 s when the report did not reach the agent). ${state} Action: ${how === "stopped" ? "start the command again and adopt it sooner, or set leftovers to report" : "stop it with kill <pid>, or start it again as a background task"}.`;
    }
    case "adopt_gone":
      return `pid ${v(ctx, "pid")} of ${v(ctx, "id")} has already exited, so there is nothing to adopt. Action: none needed; bg_status with id ${v(ctx, "id")} shows the task.`;
    case "adopt_reused":
      return `pid ${v(ctx, "pid")} now belongs to a different process than the one ${v(ctx, "id")} left (its start time changed), so it was not adopted or signalled. Action: none needed; the original process has exited.`;
    case "adopt_unverifiable":
      return `Could not read the process table to check that pid ${v(ctx, "pid")} is still the process ${v(ctx, "id")} left, so nothing was adopted. Action: make sure \`ps\` is installed and on PATH (on Linux /proc must be readable), then call bg_adopt again.`;
    case "leftover_unverified":
      return `Could not read the process table to check pid ${v(ctx, "pid")} (left by ${v(ctx, "id")}), so the leftovers setting stop did not signal it. Action: stop it manually with kill ${v(ctx, "pid")} if unwanted, and make sure \`ps\` is installed (on Linux /proc must be readable).`;
    case "signal_failed":
      return `Could not signal pid ${v(ctx, "pid")}: ${v(ctx, "error")}. It was not stopped. Action: the process may belong to another user; stop it manually with kill ${v(ctx, "pid")} (or as its owner), and check whether it is still running.`;
    case "kill_unverifiable":
      return `Could not read the process table to check that pid ${v(ctx, "pid")} (${v(ctx, "id")}, adopted) is still the adopted process, so no signal was sent and it keeps running. Action: make sure \`ps\` is installed and on PATH (on Linux /proc must be readable), then call bg_kill again, or stop it with kill ${v(ctx, "pid")}.`;
    case "kill_signal_unsupported":
      return `bg_kill cannot send SIG${v(ctx, "signal")} because the fallback runner (Pi's native operations) can only abort a task with SIGKILL. Action: call bg_kill with signal KILL or without signal, or restore the own-spawn runner (a startup warning says why it is not in use).`;
    case "write_no_stdin":
      return `${v(ctx, "id")} was not started with stdin, so it cannot take input. Action: start the command again with bash stdin true, then write with bg_write.`;
    case "write_finished":
      return `${v(ctx, "id")} has already ended (${v(ctx, "state")}), so it cannot take input. Action: use bg_output to read what it printed, or start the command again.`;
    case "write_too_large":
      return `The write is ${v(ctx, "bytes")} bytes, over the ${v(ctx, "limit")}-byte limit for one bg_write call. Action: split the data into several bg_write calls.`;
    case "write_failed":
      return `Could not write to the stdin of ${v(ctx, "id")}: ${v(ctx, "error")}. Action: read the output with bg_output to see why, and start the command again with stdin true if it still needs input.`;
    case "monitor_ended":
      return `${v(ctx, "id")} has already ended (${v(ctx, "state")}); nothing to monitor. Action: read its output with bg_output.`;
    case "stream_unsupported":
      return `Stream ${v(ctx, "stream")} was requested, but this runner only provides combined output, so combined output is returned. Action: omit stream or use combined.`;
    case "notify_failed":
      return `pi-bg could not deliver a notification (${v(ctx, "error")}). Action: use bg_status to see finished tasks, or reload Pi.`;
    case "listener_failed":
      return `A pi-bg task listener failed while ${v(ctx, "id")} was ending: ${v(ctx, "error")}. Action: report this as a pi-bg bug.`;
    case "handoff_missing":
      return `The handed-off task ${v(ctx, "id")} is missing from the registry. Action: report this as a pi-bg bug.`;
    case "shutdown_timeout":
      return `Some background tasks did not exit within ${v(ctx, "seconds")} s of shutdown and were sent SIGKILL${ctx.pid === undefined ? "" : ` (pid ${v(ctx, "pid")})`}. Action: check for leftover processes with ps, and kill them manually if they remain.`;
    case "disabled": {
      // `foreground` = 1 when the call is bash (which could also run without the pi-bg parameters).
      const extra = Number(ctx.foreground) === 1 ? ", or run the command without run_in_background and notify" : "";
      return failure("inactive", {
        reason: "pi-bg is disabled (--no-bg flag or enabled=false in pi-bg.json)",
        action: `remove --no-bg or set enabled to true in pi-bg.json, then reload${extra}`,
      });
    }
    case "bash_inactive":
      return failure("inactive", { reason: `bash is owned by ${v(ctx, "owner")}`, action: "remove the other bash override, then reload Pi" });
    case "kill_no_handle":
      return failure("kill_failed", { ...ctx, error: "the task has no live process handle yet" });
    case "kill_not_exited":
      // graceful = 0: the runner sent SIGKILL at once (no SIGTERM stage), so naming SIGTERM would be wrong
      return failure("kill_failed", { ...ctx, error: `still running ${v(ctx, "seconds")}s after ${Number(ctx.graceful) === 0 || ctx.signal === "SIGKILL" ? "SIGKILL" : `${ctx.signal ?? "SIGTERM"} and the runner's SIGKILL escalation`}` });
    case "config_unreadable":
      return `Cannot read the ${v(ctx, "label")} config ${v(ctx, "file")}: ${v(ctx, "error")}. pi-bg ignores this file and uses the default settings. Action: fix the file's permissions or path, then reload Pi.`;
    case "config_bad_json":
      return `${v(ctx, "file")} is not valid JSON: ${v(ctx, "error")}. pi-bg ignores this file and uses the default settings. Action: fix the syntax error in ${v(ctx, "file")} (a JSON validator shows where), then reload Pi.`;
    case "log_cleanup_failed":
      return `Log cleanup failed: ${v(ctx, "error")}. Old logs are not deleted this session. Action: make the log directory readable and writable (output.logDir, or pi-bg-<uid> under the system temp directory); cleanup runs again at the next session start.`;
  }
}
