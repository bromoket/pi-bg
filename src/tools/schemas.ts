// TypeBox parameter schemas for the eight pi-bg tools (DESIGN section 5). Wire keys are snake_case.
// TypeBox comes from the Pi host (peer dependency), so this module is outside src/core.

import { Type, type Static } from "typebox";

const seconds = (description: string) => Type.Number({ minimum: 0, description });
const count = (description: string) => Type.Integer({ minimum: 0, description });

export const BashParams = Type.Object({
  command: Type.String({ minLength: 1, description: "Shell command to run." }),
  timeout: Type.Optional(seconds("Hard kill limit in seconds, measured from start. Absent means no limit.")),
  run_in_background: Type.Optional(Type.Boolean({ description: "Start as a background task at once. Default false." })),
  notify: Type.Optional(
    Type.Union([Type.Literal("off"), Type.Literal("error"), Type.Literal("done")], {
      description: "Notification level for this task. Absent means the configured default.",
    }),
  ),
  description: Type.Optional(Type.String({ description: "Short label shown in task lists." })),
  stdin: Type.Optional(
    Type.Boolean({ description: "Give the command a writable stdin that bg_write feeds (for prompts and interactive programs). Default false: stdin is closed and reads see EOF. Not available with the fallback runner." }),
  ),
});

/** bash without `stdin`, for a model that is not offered bg_write (src/pi/policy.ts). */
export const BashParamsNoStdin = Type.Omit(BashParams, ["stdin"]);

export const BgStatusParams = Type.Object({
  id: Type.Optional(Type.String({ description: "Task id such as bg3. Absent lists all tasks." })),
  tail_lines: Type.Optional(count("Output lines to include. Default 10 for one task, 0 for the list.")),
  include_finished: Type.Optional(Type.Boolean({ description: "Include finished tasks. Default false (only running tasks are listed)." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum tasks per page. Default 10." })),
  offset: Type.Optional(count("Tasks to skip, for the next page. Default 0.")),
});

export const BgOutputParams = Type.Object({
  id: Type.String({ description: "Task id such as bg3." }),
  tail_lines: Type.Optional(count("Lines to return from the end. Default 50.")),
  since: Type.Optional(count("Byte cursor from a previous call; returns only newer output.")),
  grep: Type.Optional(Type.String({ description: "JavaScript regular expression, applied per line." })),
  context: Type.Optional(count("Lines of context around each grep match.")),
  max_bytes: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum bytes returned. Default 16000." })),
  stream: Type.Optional(
    Type.Union([Type.Literal("combined"), Type.Literal("stdout"), Type.Literal("stderr")], {
      description: "Which output to read. Default combined; stdout and stderr need a runner that splits them.",
    }),
  ),
});

export const BgWaitParams = Type.Object({
  ids: Type.Optional(Type.Array(Type.String(), { description: "Task ids to wait for. Absent means all running background tasks." })),
  mode: Type.Optional(
    Type.Union([Type.Literal("any"), Type.Literal("all")], {
      description: "any returns when one listed task ends; all waits for every listed task. Default any.",
    }),
  ),
  timeout_s: Type.Optional(
    Type.Number({ minimum: 0, maximum: 3600, description: "Seconds to wait at most. Default 120, maximum 3600." }),
  ),
});

/** bg_kill of one task by id, nothing else (src/pi/policy.ts killScope one): `all` and `signal` are refused, not ignored. */
export const BgKillOneParams = Type.Object(
  { id: Type.String({ description: "Id of the background task to stop, such as bg3." }) },
  { additionalProperties: false },
);

export const BgKillParams = Type.Object({
  id: Type.Optional(Type.String({ description: "Task id to kill. Give id or all, not both." })),
  all: Type.Optional(Type.Boolean({ description: "Kill every running background task. Give id or all, not both." })),
  signal: Type.Optional(
    Type.Union([Type.Literal("INT"), Type.Literal("HUP"), Type.Literal("TERM"), Type.Literal("QUIT"), Type.Literal("USR1"), Type.Literal("USR2"), Type.Literal("KILL")], {
      description: "Signal to send first, for a program that shuts down cleanly only on that one. Default TERM; SIGKILL follows after a grace period unless KILL is given. Only KILL is available when the fallback runner is in use.",
    }),
  ),
});

export const BgWriteParams = Type.Object({
  id: Type.String({ description: "Task id such as bg3. The task must have been started with stdin true." }),
  data: Type.String({ description: "Text to write to the task's stdin, exactly as given (add \\n for Enter). At most 65536 bytes per call; may be empty with eof true." }),
  eof: Type.Optional(Type.Boolean({ description: "Close stdin after this write, so the program reads end of input. Default false." })),
});

export const BgMonitorParams = Type.Object({
  id: Type.String({ description: "Task id such as bg3. The task must still be running." }),
  grep: Type.Optional(Type.String({ description: "JavaScript regular expression, tested against each new output line. Absent reports every new line." })),
  max_notifications: Type.Optional(
    Type.Integer({ minimum: 1, maximum: 100, description: "The monitor stops after this many notifications. Default 10, maximum 100." }),
  ),
  stop: Type.Optional(Type.Boolean({ description: "Stop the monitor on this task instead of starting one. Default false." })),
});

export const BgAdoptParams = Type.Object({
  id: Type.String({ description: "Id of the finished task whose report listed the process, such as bg3." }),
  pid: Type.Integer({ minimum: 1, description: "Pid of the leftover process, from that task's report." }),
});

export type ToolName = "bash" | "bg_status" | "bg_output" | "bg_wait" | "bg_kill" | "bg_write" | "bg_monitor" | "bg_adopt";

export const TOOL_NAMES: readonly ToolName[] = ["bash", "bg_status", "bg_output", "bg_wait", "bg_kill", "bg_write", "bg_monitor", "bg_adopt"];

export const SCHEMAS = {
  bash: BashParams,
  bg_status: BgStatusParams,
  bg_output: BgOutputParams,
  bg_wait: BgWaitParams,
  bg_kill: BgKillParams,
  bg_write: BgWriteParams,
  bg_monitor: BgMonitorParams,
  bg_adopt: BgAdoptParams,
} satisfies Record<ToolName, unknown>;

export type BashArgs = Static<typeof BashParams>;
export type BgStatusArgs = Static<typeof BgStatusParams>;
export type BgOutputArgs = Static<typeof BgOutputParams>;
export type BgWaitArgs = Static<typeof BgWaitParams>;
export type BgKillArgs = Static<typeof BgKillParams>;
export type BgWriteArgs = Static<typeof BgWriteParams>;
export type BgMonitorArgs = Static<typeof BgMonitorParams>;
export type BgAdoptArgs = Static<typeof BgAdoptParams>;
