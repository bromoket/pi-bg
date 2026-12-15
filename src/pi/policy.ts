// Which management surface the model gets. The upstream entry (src/index.ts) offers everything; the Linux pilot
// entry (src/pilot.ts) lets the model run commands and look after its own tasks by id, nothing more.

import type { ToolName } from "../tools/schemas.js";

export type BgToolName = Exclude<ToolName, "bash">;

export interface ToolPolicy {
  /** bg_* tools registered for the model; bash is always registered. */
  bgTools: ReadonlySet<BgToolName>;
  /** bash offers `stdin` (a writable stdin for bg_write). */
  bashStdin: boolean;
  /** bg_kill: `one` task by id with the default TERM then KILL; `any` also takes `all` and a chosen signal. */
  killScope: "one" | "any";
  /** How the model is told that a task's end reaches it: `wake` (ending the turn is enough) or `next-turn` (with the next user prompt). */
  notices: "wake" | "next-turn";
  /** Active only in Pi's interactive terminal; print, json and rpc runs keep the built-in bash unchanged. */
  interactiveOnly: boolean;
}

export const UPSTREAM_POLICY: ToolPolicy = {
  bgTools: new Set<BgToolName>(["bg_adopt", "bg_status", "bg_output", "bg_wait", "bg_kill", "bg_write", "bg_monitor"]),
  bashStdin: true,
  killScope: "any",
  notices: "wake",
  interactiveOnly: false,
};

/** No adoption of foreign processes, no stdin, no output monitors, no bulk or custom-signal kills; task ends are reported with the next prompt. */
export const PILOT_POLICY: ToolPolicy = {
  bgTools: new Set<BgToolName>(["bg_status", "bg_output", "bg_wait", "bg_kill"]),
  bashStdin: false,
  killScope: "one",
  notices: "next-turn",
  interactiveOnly: true,
};

export function policyOf(s: { policy?: ToolPolicy }): ToolPolicy {
  return s.policy ?? UPSTREAM_POLICY;
}

/** Leftover reports suggest bg_adopt only when the model has it. */
export function adoptHint(p: ToolPolicy): boolean {
  return p.bgTools.has("bg_adopt");
}
