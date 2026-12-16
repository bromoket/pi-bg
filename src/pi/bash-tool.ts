// Replacing `bash` tool (DESIGN sections 4, 5.1, 11). Foreground commands run through Pi's native bash tool,
// built per call with a custom `exec` that delegates to the ProcessRunner. Both launch modes receive the native
// prefix, cwd and session environment. A sentinel from `exec` returns an immediate job result without restarting it.

import os from "node:os";
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AgentToolResult, ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { HandoffReason, TaskId, TaskSpec } from "../contract.js";
import { BASH_GUIDELINES, failure, leftoversText, NEXT_TURN_BASH_GUIDELINES } from "../core/format.js";
import { effectiveBgTimeoutMs, effectiveNotifyLevel } from "../core/timeout-policy.js";
import { BashParams, BashParamsNoStdin, type BashArgs } from "../tools/schemas.js";
import { adoptHint, policyOf } from "./policy.js";
import { reportDelivered } from "./adopt.js";
import { bashRenderResult } from "./bash-render.js";
import { toBashHandoffResult } from "./results.js";
import type { Services } from "./runtime.js";
import { startTask } from "./start-task.js";

/** How long a finished foreground command waits for the leftover scan before returning without it. */
export const FOREGROUND_LEFTOVER_WAIT_MS = 250;

const SENTINEL_PREFIX = "pi-bg-handoff:";
const HANDOFF_TAIL_LINES = 20;
// Match Pi's local shell limit: a larger delay wraps to a near-immediate Node timer.
const MAX_HARD_TIMEOUT_MS = 2_147_483_647;

function hardTimeoutMs(seconds: number | undefined): number | null {
  if (seconds === undefined) return null;
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error("Invalid timeout: must be a finite number of seconds");
  }
  const ms = Math.ceil(seconds * 1000);
  if (ms > MAX_HARD_TIMEOUT_MS) {
    throw new Error(`Invalid timeout: maximum is ${MAX_HARD_TIMEOUT_MS / 1000} seconds`);
  }
  return ms;
}

const BG_DESCRIPTION_HEAD =
  " pi-bg additions: set run_in_background to start a command in the background at once (a foreground command still running at the operator's handoff time moves there by itself, unkilled), notify (off, error, done)";
const BG_DESCRIPTION = `${BG_DESCRIPTION_HEAD}, description (task label) and stdin (true gives the command a writable stdin for bg_write).`;
const BG_DESCRIPTION_NO_STDIN = `${BG_DESCRIPTION_HEAD} and description (task label).`;

/** One in-flight foreground call: what the handoff needs to unblock the pending native `execute`. */
interface Foreground {
  taskId: TaskId;
  toolCallId: string;
  handedOff: boolean;
  /** Settles the pending exec by rejecting; set once the exec promise exists. */
  reject(err: Error): void;
  detach(): void;
}

interface HandoffInfo {
  taskId: TaskId;
  reason: HandoffReason;
}

/**
 * The whole sentinel/handoff mechanism in one place (DESIGN 4.1: swappable for the exit-0 fallback, where `trigger`
 * resolves exec with exit 0 and `recover` runs on the native result instead of on a caught error).
 */
export function handoffMechanism() {
  const sideTable = new Map<string, HandoffInfo>(); // toolCallId -> task, not error identity
  return {
    /** Makes the pending exec of `fg` stop with the sentinel. */
    trigger(fg: Foreground, reason: HandoffReason): void {
      fg.handedOff = true;
      fg.detach();
      sideTable.set(fg.toolCallId, { taskId: fg.taskId, reason });
      fg.reject(new Error(`${SENTINEL_PREFIX}${fg.taskId}`));
    },
    /** Maps whatever the native tool threw to a handoff, or undefined when it was an ordinary error. */
    recover(toolCallId: string, err: unknown): HandoffInfo | undefined {
      const hit = sideTable.get(toolCallId);
      if (hit) {
        sideTable.delete(toolCallId);
        return hit;
      }
      const message = err instanceof Error ? err.message : "";
      if (message.startsWith(SENTINEL_PREFIX)) return { taskId: message.slice(SENTINEL_PREFIX.length), reason: "user" };
      return undefined;
    },
  };
}

function exitCodeOf(code: number | null, signal: string | null): number | null {
  if (code !== null) return code;
  const n = signal ? os.constants.signals[signal as NodeJS.Signals] : undefined;
  return n === undefined ? null : 128 + n;
}

export function registerBashTool(
  pi: ExtensionAPI,
  s: Services,
): { handoff(id: TaskId, reason: HandoffReason): boolean; handoffAllMovable(reason: HandoffReason): TaskId[] } {
  const policy = policyOf(s);
  const mechanism = handoffMechanism();
  const foregrounds = new Map<TaskId, Foreground>();
  const nativeInfo = createBashToolDefinition(process.cwd());

  function handoff(id: TaskId, reason: HandoffReason): boolean {
    const task = s.registry.get(id);
    const fg = foregrounds.get(id);
    if (!task || task.state !== "foreground" || !fg) return false; // terminal, already moved, or not ours
    s.registry.dispatch(id, { type: "handoff", reason, at: s.clock.now() });
    foregrounds.delete(id);
    mechanism.trigger(fg, reason);
    return true;
  }

  function handoffAllMovable(reason: HandoffReason): TaskId[] {
    return s.registry
      .movable()
      .map((t) => t.id)
      .filter((id) => handoff(id, reason));
  }

  function specOf(toolCallId: string, p: BashArgs, cwd: string): TaskSpec {
    return {
      command: p.command,
      cwd,
      label: p.description,
      hardTimeoutMs: hardTimeoutMs(p.timeout),
      // The operator owns the foreground budget (config, /bg timeout); a stale caller's bg_timeout is ignored.
      bgTimeoutMs: effectiveBgTimeoutMs({
        sessionSeconds: s.overrides.bgTimeoutSeconds,
        configSeconds: s.config().bgTimeoutSeconds,
      }),
      notify: effectiveNotifyLevel({ call: p.notify, session: s.overrides.notifyLevel, config: s.config().notify.default }),
      startInBackground: p.run_in_background === true,
      ...(policy.bashStdin && p.stdin === true && { stdin: true }),
      toolCallId,
    };
  }

  function handoffResult(taskId: TaskId, reason: HandoffReason): AgentToolResult<Record<string, unknown>> {
    const task = s.registry.get(taskId);
    if (!task) throw new Error(failure("handoff_missing", { id: taskId }));
    const tail = s.runtime.get(taskId)?.tail.lines(HANDOFF_TAIL_LINES) ?? [];
    // Only the session's first handoff carries the follow-up reminder (#52). "First" is by creation order, so in a parallel ctrl+b move the oldest task
    // keeps it; a task created earlier but handed off later repeats it, which costs a line and never leaves the agent without it.
    const all = s.registry.list();
    // A failed start returned an error and an adopted task a bg_adopt result, not a handoff text, so neither counts.
    const first = !all.slice(0, all.findIndex((t) => t.id === taskId)).some((t) => t.handoffReason !== undefined && t.state !== "spawn_failed" && t.spec.adopted === undefined);
    return toBashHandoffResult(task, tail, task.handoffReason ?? reason, undefined, first);
  }

  /** Pi's `shellCommandPrefix` setting, read per call (it can change at runtime); undefined when unset or unreadable. */
  function shellPrefix(): string | undefined {
    try {
      return pi.getSettings().shellCommandPrefix || undefined;
    } catch {
      return undefined;
    }
  }

  /** Foreground calls' leftover scans, read by `execute` once the native result exists (issue #40). */
  const scans = new Map<string, { id: TaskId; done: Promise<void> }>();

  /**
   * Appends the leftover report to a finished foreground result. Waits at most FOREGROUND_LEFTOVER_WAIT_MS for the scan (the state change
   * already happened); on expiry the result says so and bg_status has the details once the scan lands.
   */
  async function withLeftovers<R extends { content: AgentToolResult<unknown>["content"] }>(toolCallId: string, result: R): Promise<R> {
    const scan = scans.get(toolCallId);
    scans.delete(toolCallId);
    if (!scan) return result;
    let timer: unknown;
    const late = new Promise<true>((resolve) => {
      timer = s.clock.setTimeout(() => resolve(true), FOREGROUND_LEFTOVER_WAIT_MS);
    });
    const timedOut = await Promise.race([scan.done.then(() => false as const), late]);
    s.clock.clearTimeout(timer);
    const extra = timedOut
      ? `The scan for processes left running by this command did not finish in time; bg_status with id ${scan.id} shows them if there are any.`
      : leftoversText(s.registry.get(scan.id)?.leftovers, adoptHint(policy) ? scan.id : undefined);
    if (!extra) return result;
    if (!timedOut) reportDelivered(s, scan.id); // the pid is in front of the agent now (#46): the adoption window ends with its next turn
    const content = [...result.content];
    content.push({ type: "text", text: `\n${extra}` });
    return { ...result, content };
  }

  function makeExec(toolCallId: string, p: BashArgs) {
    return (command: string, cwd: string, o: { onData: (d: Buffer) => void; signal?: AbortSignal; env?: NodeJS.ProcessEnv }) =>
      new Promise<{ exitCode: number | null }>((resolve, reject) => {
        // A pre-aborted request must not execute even the first part of the command.
        if (o.signal?.aborted) return reject(new Error("aborted"));
        const spec = specOf(toolCallId, p, cwd);
        let settled = false;
        const fg: Foreground = {
          taskId: "",
          toolCallId,
          handedOff: false,
          reject: (err) => settle(() => reject(err)),
          detach: () => o.signal?.removeEventListener("abort", onAbort),
        };
        const settle = (fn: () => void): void => {
          if (settled) return;
          settled = true;
          fg.detach();
          foregrounds.delete(fg.taskId);
          fn();
        };
        const onAbort = (): void => {
          if (settled || fg.handedOff) return;
          const task = s.registry.get(fg.taskId);
          if (task && task.state === "foreground") {
            s.registry.dispatch(fg.taskId, { type: "kill_requested", cause: "turn_abort", at: s.clock.now() });
            s.runtime.get(fg.taskId)?.handle?.kill("term");
          }
          settle(() => reject(new Error("aborted")));
        };

        const env = o.env ? Object.fromEntries(Object.entries(o.env).filter((e): e is [string, string] => e[1] !== undefined)) : undefined;
        const r = startTask(s, spec, {
          runCommand: command,
          env,
          hooks: spec.startInBackground ? undefined : {
            onData: (chunk) => {
              if (!fg.handedOff && !settled) o.onData(Buffer.from(chunk));
            },
            onExit: (info) => settle(() => resolve({ exitCode: exitCodeOf(info.code, info.signal) })),
            onHandoffTimer: () => {
              handoff(fg.taskId, "bg_timeout");
            },
            onHardTimeout: () => settle(() => reject(new Error(`timeout:${p.timeout}`))),
          },
        });
        if (!r.ok) return settle(() => reject(new Error(r.message)));
        fg.taskId = r.task.id;
        if (spec.startInBackground) {
          mechanism.trigger(fg, "requested");
          return;
        }
        scans.set(toolCallId, { id: r.task.id, done: r.leftoversDone });
        if (!settled) foregrounds.set(fg.taskId, fg);
        if (o.signal?.aborted) onAbort();
        else o.signal?.addEventListener("abort", onAbort, { once: true });
      });
  }

  pi.registerTool({
    name: "bash",
    label: nativeInfo.label,
    description: nativeInfo.description + (policy.bashStdin ? BG_DESCRIPTION : BG_DESCRIPTION_NO_STDIN),
    promptSnippet: nativeInfo.promptSnippet,
    promptGuidelines: [...(nativeInfo.promptGuidelines ?? []), ...(policy.notices === "next-turn" ? NEXT_TURN_BASH_GUIDELINES : BASH_GUIDELINES)],
    parameters: policy.bashStdin ? BashParams : BashParamsNoStdin,
    renderShell: nativeInfo.renderShell,
    renderCall: nativeInfo.renderCall,
    renderResult: bashRenderResult(s, nativeInfo),
    async execute(toolCallId: string, params: BashArgs, signal, onUpdate, ctx: ExtensionToolContext) {
      s.ctx.current = ctx;
      const cwd = ctx?.cwd || process.cwd();
      const inactiveText = s.inactiveReason?.();
      if (!s.config().enabled || inactiveText) {
        // Pass-through: Pi's own bash with its default operations. A call that needs pi-bg (background, notify) must not silently run in the foreground.
        if (params.run_in_background === true || params.notify !== undefined || (policy.bashStdin && params.stdin !== undefined)) {
          const message = inactiveText ?? failure("disabled", { foreground: 1 });
          s.ui.notify(message, "error");
          throw new Error(message);
        }
        return createBashToolDefinition(cwd).execute(toolCallId, params, signal, onUpdate, ctx);
      }
      const native = createBashToolDefinition(cwd, { operations: { exec: makeExec(toolCallId, params) }, commandPrefix: shellPrefix() });
      try {
        return await withLeftovers(toolCallId, await native.execute(toolCallId, params, signal, onUpdate, ctx));
      } catch (err) {
        scans.delete(toolCallId);
        const hit = mechanism.recover(toolCallId, err);
        if (!hit) throw err;
        return handoffResult(hit.taskId, hit.reason);
      }
    },
  });

  return { handoff, handoffAllMovable };
}
