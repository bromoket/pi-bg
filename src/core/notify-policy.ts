// Notification policy (DESIGN section 9). Pure: time from the injected clock,
// delivery through the NotificationSink port, status kept on the task record via
// the registry (notify_status events). Status only moves forward
// (none -> pending -> sent -> acked, or none/pending -> suppressed) except the one
// redelivery that returns a lost `sent` task to `pending`.

import type {
  BgConfig, Clock, KillCause, NotificationItem, NotificationSink, Task, TaskEvent, TaskId, TimerHandle,
} from "../contract.js";
import type { TaskRegistry } from "./registry.js";

const TERMINAL = new Set(["exited", "killed", "timed_out", "spawn_failed"]);
// An explicit operator stop is reported separately from configurable completion notices.
const QUIET_KILLS: ReadonlySet<KillCause> = new Set<KillCause>(["bg_kill", "shutdown", "turn_abort"]);
const isOperatorStop = (t: Task): boolean => t.state === "killed" && t.killCause === "command";

/** True when the outcome counts as an error: not a clean exit, a non-zero code or a signal. Shared by the "error" level and the renderer colour. */
export function isErrorOutcome(t: Pick<Task, "state" | "exitCode" | "signal">): boolean {
  return t.state !== "exited" || (t.exitCode ?? 0) !== 0 || (t.signal ?? null) !== null;
}

/** Line count plus a 32-bit FNV-1a hash of the lines: enough to tell "the same tail" without keeping the output. */
export function tailFingerprint(lines: readonly string[]): string {
  let h = 0x811c9dc5;
  const text = lines.join("\n");
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${lines.length}:${h.toString(16)}`;
}

export class NotificationPolicy {
  private queue: TaskId[] = [];
  private timer: TimerHandle | undefined;
  private readonly handled = new Set<TaskId>(); // once-only latch for terminal transitions
  private readonly redelivered = new Set<TaskId>(); // at most one redelivery per task
  private readonly heldForNextTurn = new Set<TaskId>(); // sent as nextTurn: Pi's next-turn buffer survives Esc, so not lost
  private readonly shown = new Map<TaskId, string>(); // fingerprint of the tail each task's last sent notification carried (#52); a few bytes per task, not the lines

  constructor(
    private readonly deps: {
      clock: Clock;
      config: BgConfig["notify"];
      registry: TaskRegistry;
      sink: NotificationSink;
      summarize: (t: Task) => NotificationItem;
    },
  ) {}

  onTaskEvent(t: Task, ev: TaskEvent, applied: boolean): void {
    if (ev.type === "notify_status" || !applied) return;
    if (!TERMINAL.has(t.state)) return;
    // A task that ended while still foreground returned its result through the open
    // tool call; nothing to notify and nothing to latch.
    if (t.handoffReason === undefined) return;
    if (this.handled.has(t.id) || t.notifyStatus !== "none") return;
    this.handled.add(t.id);

    if (isOperatorStop(t)) {
      this.deps.registry.dispatch(t.id, { type: "notify_status", status: "pending" });
      // Queue immediately so an explicit prompt just after /bg kill also sees it.
      this.heldForNextTurn.add(t.id);
      this.deps.registry.dispatch(t.id, { type: "notify_status", status: "sent" });
      this.deps.sink.send({
        items: [{ cause: "operator_stop", task: { id: t.id, state: "killed" }, tail: [] }],
        redelivery: false,
      }, { deliverAs: "nextTurn", triggerTurn: false });
      return;
    }

    if (!this.isDue(t)) {
      this.deps.registry.dispatch(t.id, { type: "notify_status", status: "suppressed" });
      return;
    }
    this.deps.registry.dispatch(t.id, { type: "notify_status", status: "pending" });
    this.queue.push(t.id);
    if (this.deps.config.batchMs <= 0) {
      this.flush();
    } else if (this.timer === undefined) {
      this.timer = this.deps.clock.setTimeout(() => this.flush(), this.deps.config.batchMs);
    }
  }

  /** True when the task's last sent notification carried exactly `lines` (compared by fingerprint). Lets bg_wait avoid repeating them (#52). */
  showedTail(id: TaskId, lines: readonly string[]): boolean {
    const f = this.shown.get(id);
    return f !== undefined && f === tailFingerprint(lines);
  }

  // A tool result already told the agent about this terminal task.
  markAgentSaw(id: TaskId): void {
    const t = this.deps.registry.get(id);
    if (!t || !TERMINAL.has(t.state) || isOperatorStop(t)) return;
    if (t.notifyStatus === "none" || t.notifyStatus === "pending") {
      this.handled.add(id);
      this.queue = this.queue.filter((q) => q !== id);
      if (this.queue.length === 0) this.clearTimer();
      this.deps.registry.dispatch(id, { type: "notify_status", status: "suppressed" });
    } else if (t.notifyStatus === "sent") {
      this.markAcked([id]);
    }
  }

  markAcked(ids: TaskId[]): void {
    for (const id of ids) {
      this.heldForNextTurn.delete(id);
      if (this.deps.registry.get(id)?.notifyStatus === "sent") {
        this.deps.registry.dispatch(id, { type: "notify_status", status: "acked" });
      }
    }
  }

  // After an aborted run, messages sent but never acked are probably lost (Esc clears
  // the steer and follow-up queues). Redeliver each such task once, as nextTurn, without waking.
  // A message sent as nextTurn is not lost: Pi still holds it for the next prompt.
  onAgentSettled(aborted: boolean): void {
    if (!aborted) return;
    const lost = this.deps.registry.list().filter(
      (t) => t.notifyStatus === "sent" && !this.heldForNextTurn.has(t.id) && !t.notifyRedelivered && !this.redelivered.has(t.id),
    );
    if (lost.length === 0) return;
    for (const t of lost) {
      this.redelivered.add(t.id);
      this.deps.registry.dispatch(t.id, { type: "notify_status", status: "pending" });
    }
    // Mark sent before sending: an ack (message_end) may arrive synchronously inside sink.send.
    const items = lost.map((t) => this.deps.summarize(this.deps.registry.get(t.id) ?? t));
    for (const item of items) this.shown.set(item.task.id, tailFingerprint(item.tail));
    for (const t of lost) this.deps.registry.dispatch(t.id, { type: "notify_status", status: "sent" });
    this.deps.sink.send({ items, redelivery: true }, { deliverAs: "nextTurn", triggerTurn: false });
  }

  // Ends the batching window now: one message for everything pending.
  flush(): void {
    this.clearTimer();
    const tasks = this.queue
      .map((id) => this.deps.registry.get(id))
      .filter((t): t is Task => t !== undefined && t.notifyStatus === "pending");
    this.queue = [];
    if (tasks.length === 0) return;
    // Mark sent before sending: an ack (message_end) may arrive synchronously inside sink.send.
    const items = tasks.map((t) => this.deps.summarize(t));
    for (const item of items) this.shown.set(item.task.id, tailFingerprint(item.tail));
    const { delivery, wake } = this.deps.config;
    for (const t of tasks) {
      if (delivery === "nextTurn") this.heldForNextTurn.add(t.id);
      this.deps.registry.dispatch(t.id, { type: "notify_status", status: "sent" });
    }
    this.deps.sink.send({ items, redelivery: false }, { deliverAs: delivery, triggerTurn: wake });
  }

  // Drops the pending batch without sending (teardown: a message now would wake a dying session).
  discard(): void {
    this.clearTimer();
    const ids = this.queue;
    this.queue = [];
    for (const id of ids) {
      if (this.deps.registry.get(id)?.notifyStatus === "pending") this.deps.registry.dispatch(id, { type: "notify_status", status: "suppressed" });
    }
  }

  private clearTimer(): void {
    if (this.timer !== undefined) this.deps.clock.clearTimeout(this.timer);
    this.timer = undefined;
  }

  private isDue(t: Task): boolean {
    const level = t.spec.notify;
    if (level === "off") return false;
    if (t.state === "killed") return level === "done" && !(t.killCause !== undefined && QUIET_KILLS.has(t.killCause));
    if (level === "done") return true;
    // level "error": non-zero exit, death by signal, hard timeout, spawn failure
    return isErrorOutcome(t);
  }
}
