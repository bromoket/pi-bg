# pi-bg

[![CI](https://github.com/jszaday/pi-bg/actions/workflows/ci.yml/badge.svg)](https://github.com/jszaday/pi-bg/actions/workflows/ci.yml) [![license](https://img.shields.io/github/license/jszaday/pi-bg)](LICENSE)

Background tasks for the [Pi coding agent](https://github.com/earendil-works/pi) (`pi-coding-agent`). Pi's built-in `bash` tool blocks the agent until a command ends, so a dev server, a long build or a slow test run either stalls the session or has to be killed. pi-bg lets a running command move to the background while the agent keeps working, and gives the agent tools to check on it, wait for it and stop it.

## This fork: Linux pilot (bromoket/pi-bg, branch `bromo`)

Pi loads `src/pilot.ts`, which runs pi-bg with `PILOT_POLICY` (`src/pi/policy.ts`): the model gets `bash`, `bg_status`, `bg_output`, `bg_wait` and `bg_kill` of one task by id. There is no `bg_adopt`, `bg_write`/`stdin`, `bg_monitor`, `all` or custom signal, and no per-call handoff time: the foreground budget is the operator's (`bgTimeoutSeconds`, default 30 s). Operator limits come from `pi-bg.json`, for example `notify.delivery` `nextTurn` with `wake` false, `maxRunningTasks`, `output.maxLogBytes` and the new `output.maxTotalLogBytes` (0 = no total budget). Log files are opened without following symbolic links. The pilot is active only in Pi's interactive terminal: print, json and rpc runs keep the built-in bash (a background request is refused with the reason), and a pi-subagents child (`PI_SUBAGENT_CHILD=1`) registers nothing. `src/index.ts` keeps the upstream surface.

## Status

Version 0.3.0, available from npm and git (see Install). Tested against Pi 1.10.0; POSIX only (Linux and macOS). All six features below are implemented and covered by unit tests and live (gated) tests against a real Pi session. Open items are tracked in [GitHub issues](https://github.com/jszaday/pi-bg/issues).

Requirements: Pi (`pi-coding-agent`) 1.10.0, the version it is tested against; Node.js 22.19 or newer; a POSIX system (Linux or macOS).

## Features

- `ctrl+b` moves a running `bash` command to the background (the key is rebindable).
- A command can start in the background directly.
- `bg_wait` blocks the agent until a task ends, and is interrupted when a new steering message arrives, so the user is never locked out. Other extensions that queue messages for the agent can also interrupt it by emitting `pi-bg:wake` on `pi.events` (see DESIGN.md section 8.5).
- Optional notifications to the agent when a task completes or fails.
- Queries for status, output and tail, including runtime and separate stdout and stderr.
- Handoff time (`bgTimeoutSeconds` in `pi-bg.json`, or `/bg timeout` for the session): a foreground command that runs longer than this moves to the background automatically. Default 30 s. It is the operator's setting: the model cannot change it per call.

## Install

From npm:

```
pi install npm:@jszaday/pi-bg
```

From git, pinned to a release tag:

```
pi install git:github.com/jszaday/pi-bg@v0.3.0
```

From git, latest `main`:

```
pi install git:github.com/jszaday/pi-bg
```

From a local checkout:

```
pi install /path/to/pi-bg
```

The install commands above write a package entry to `~/.pi/agent/settings.json`. Add `-l` to write it to `.pi/settings.json` instead; Pi reads project declarations only after the project is trusted. To try the extension for one run without installing it, pass `-e /path/to/pi-bg`. The package is loaded through the `pi.extensions` field of `package.json`, which points at `src/index.ts`. See Pi's package documentation for the other source forms.

## Example

Ask the agent: "Start the dev server in the background, then check that it came up." The agent calls `bash` with `run_in_background` set and gets back a task id and a log path. It then calls `bg_status` to see that the task is running, and `bg_output` to read the server's startup lines. When you are done, ask it to stop the server (`bg_kill`), or run `/bg kill all` yourself.

## Tools

`bash` replaces the built-in `bash` tool and adds four parameters: `run_in_background` (start the command as a background task at once), `notify` (`off`, `error` or `done` for this task) `description` (a short label shown in task lists) and `stdin` (give the command a writable stdin for `bg_write`; default off, so a program that reads stdin sees end of input). A call that is moved to the background returns a normal result with the task id; the command is not killed.

`bg_status` lists background tasks, or shows one task with the last lines of its output. It reports state, runtime, exit code and whether the task's notification has been delivered. A list shows running tasks first, most recent first, 10 per page (`limit`, `offset`); finished tasks are hidden unless `include_finished` is true.

`bg_output` reads a task's output. It returns the tail by default, or only new output after a byte cursor from the previous call, and it can filter lines with a regular expression and select stdout or stderr.

`bg_wait` blocks until a task ends (or until any or all of a set of tasks end) or until a timeout passes. The wait is interruptible: a user message, or Esc, returns control to the agent.

`bg_kill` stops one task by id, or all tasks. It sends SIGTERM to the task's process group and sends SIGKILL if the group is still alive after a short grace period. The optional `signal` (`INT`, `HUP`, `TERM`, `QUIT`, `USR1`, `USR2` or `KILL`) replaces the first signal; `KILL` skips the grace period. The fallback runner accepts only `KILL`.

`bg_write` writes text to the stdin of a running task that was started with `stdin` true, and with `eof` closes stdin so the program sees end of input. One call carries at most 64 KiB. A task started without stdin, or one that has ended, is rejected with an explanation. The fallback runner does not support `stdin`.

`bg_monitor` turns new output lines of a running task into notifications, so the agent is woken by specific output (a "ready" line, an error) instead of polling `bg_output`. An optional `grep` (JavaScript regex) keeps only matching lines. Lines are batched per second (at most 20 per message), and the monitor stops after `max_notifications` messages (default 10, maximum 100) or when the task ends; `stop` ends it earlier, and a new call replaces it. Lines printed before the call are not included, monitor messages are not sent again if lost (the log keeps everything), a monitor does not survive a reload, and a message does not end a running `bg_wait`.

`bg_adopt` turns a process that outlived a finished task (see the leftover report under Limits) into a background task. The agent passes the id of the task whose report listed the process and its pid; pi-bg re-reads the process and requires the same pid with the same start time, so a pid that was reused is refused. The new task has a status, a wake when it ends, `bg_kill` with the usual grace period, and the same cleanup at shutdown as other tasks. `bg_kill` on an adopted task signals only that pid, not its children. pi-bg is not the process's parent, so the exit is noticed by watching the pid and the exit code is reported as unknown. A job started with `&` is read from the original task's log: what it prints after that task exited keeps being appended to the log (within the log size limit) while the job holds the task's stdout or stderr, and a job that redirects its output elsewhere writes there instead. A process that left the group has no output pi-bg can read, and the task says so. A leftover can be adopted until the end of the agent's next turn after the report. That holds when the report reached the agent (in the foreground result, or in a notification that was built after the scan); otherwise a 60 second timer bounds it, and the pid is visible in `bg_status`.

## Events for other extensions

pi-bg publishes task lifecycle events (`pi-bg:task`) and answers a running-task query (`pi-bg:query`) on Pi's shared event bus `pi.events`, so other extensions can tell whether background tasks are running. The contract is in DESIGN section 18.

## Works well with

[pelegate](https://pi.dev/packages/@jszaday/pi-pelegate) delegates to child agents. When both are installed, a child's running background tasks are reported to its owner and can wake it, through the contract in DESIGN section 18 (`pi-bg:task`, `pi-bg:query`, `pi-bg:wake`).

## Commands

`/bg` with no argument opens the shells panel in the terminal UI (see Shells panel below); `/bg list` prints the tasks as text, which is also what `/bg` does in RPC, print and json modes. `/bg tail <id>` shows the tail of one task. It also stops tasks (`/bg kill <id>` or `/bg kill all`), sets the session timeout and notification level (`/bg timeout <s>`, `/bg notify <level>`) for the current session only, and moves the running command to the background (`/bg move`). `/bg help` lists the subcommands.

## Shells panel

The footer shows `N shells` while background tasks run. When the editor is empty, press Down to highlight that count (reverse video), then Enter to open the shells panel; Esc or Up clears the highlight, and any other key clears it and goes to the editor as usual. `/bg` with no argument opens the same panel.

The panel lists every background task with its id, state, runtime, command and last output line. Up, Down, PageUp and PageDown select a task. Enter shows its live output, which follows new output; scrolling with the arrow or page keys pauses following, and scrolling back to the bottom resumes it. `x` kills the selected running shell at once, like `/bg kill`. Esc goes back to the list, and closes the panel from the list.

Down is captured only when pi-bg can tell that the editor itself has focus, so it never takes the key from a dialog, an overlay or the autocomplete menu; with a custom editor, Down is left alone. This has not yet been run against a real Pi; it rests on reading Pi 1.5.1 source (DESIGN.md sections 2 and 14).

## Keys

The move key is `ctrl+b` by default. It is captured only while a movable `bash` command is running, so cursor-left in the editor works at other times. A hint line with a countdown to the automatic handoff appears beneath the command's "Elapsed" line after a short delay. In tmux, `ctrl+b` is also the tmux prefix, so press it twice to deliver one press to Pi. To use another key, set `key` in `pi-bg.json` (modifiers `ctrl`, `shift`, `alt`, `super` joined to one key, such as `ctrl+g`; case and `-` instead of `+` are accepted). A value that is not a key id is reported and the default key is used. The `keybindings.json` custom action is not supported: Pi accepts the entry but does not resolve it for extensions.

## Configuration

Settings come from three sources, highest precedence first: `/bg` session overrides, command-line flags, and config files. Per-call parameters override all of these.

Flags:

- `--bg-timeout <seconds>` sets the session timeout.
- `--bg-notify <level>` sets the notification level.
- `--no-bg` disables pi-bg: `bash` runs unchanged and the `bg_*` tools report that they are inactive.

Config files are JSON with the same keys as in the defaults table in [DESIGN.md](https://github.com/jszaday/pi-bg/blob/main/DESIGN.md#6-configuration), which is the single source for key names, meanings and default values:

- Global: `pi-bg.json` in Pi's agent directory (`getAgentDir()`, normally `~/.pi/agent`).
- Project: `.pi/pi-bg.json` in the working directory. It is read only when the project is trusted. An untrusted project's file is ignored.

`leftovers` (`report` or `stop`, default `report`) decides what happens to a leftover process that nobody adopted when its adoption window closes. `report` does nothing, as before. `stop` sends SIGTERM, waits `kill.termGraceMs`, then sends SIGKILL, re-checking pid and start time before each signal. It acts only on leftovers whose report reached the agent, so a process the agent was never shown is not stopped. Example: `{ "leftovers": "stop" }` in `pi-bg.json`.

An invalid key is not fatal. pi-bg reports the key, the problem and the default it used.

## Limits

- `/new`, resume, fork and quit stop every running background task, and so does `/reload` unless you set `lifecycle.keepOnReload` to `true` in `pi-bg.json`: then background tasks keep running through a reload and are available again afterwards (a task still in the foreground is stopped). Tasks are never persisted across Pi restarts.
- The process group is the unit of cleanup. A process that starts its own session (`setsid`) leaves the group and survives `bg_kill` and shutdown (it is reported when the task ends, see below).
- A job a task starts with `&` (for example `sleep 300 &`) keeps running after the task shows `exited`; pi-bg leaves it alone until the session ends, then kills it (SIGKILL, no grace period), also after a Pi crash. Its later output is still appended to the task's log (within the log size limit).
- When a task ends, pi-bg reports the processes that outlived it (pid, command, and whether it is still in the task's group or left it) in the task's notification and in `bg_status`; it only reports them unless the agent adopts them with `bg_adopt` or `leftovers` is `stop` (see above). Processes that left the group (`setsid`, a daemon) are found by sampling the shell's descendants every 2 seconds while any task runs, so one that escapes and double-forks between samples, or within the first 2 seconds, is missed. After `bg_kill`, a timeout or shutdown, jobs in the group are not reported (the group is being killed). The report is attached right after the task ends. A foreground command's result includes it if the scan finishes within 250 ms (otherwise the result says the scan was late; a command that fails or times out gets no report in its result). `bg_status` always has it once the scan lands. A background task's notification includes it only if the scan lands before the notification is built: with `notify.batchMs` above 0 that is within the batching window, with `batchMs` 0 the notification goes out at once and never includes it. Reporting reads `/proc` on Linux and `ps` elsewhere; on Windows or when the process table cannot be read nothing is reported and pi-bg warns once.
- If Pi is killed with SIGKILL or crashes, a small detached watcher per task kills the task's process group within about a second of Pi disappearing (see [DESIGN.md](https://github.com/jszaday/pi-bg/blob/main/DESIGN.md), section 12). Without the watcher (unavailable on the platform, or the fallback runner, which exposes no pid), such tasks can survive as orphans.
- Output logs are written under the system temporary directory. Logs of finished tasks outlive the session and are removed after a retention period. A task whose log reaches the per-task cap stops writing to the log; it is not killed, and its in-memory tail keeps updating.
- Windows is not supported.

For the reasoning behind these limits, the known limitations and the planned work, see [DESIGN.md](https://github.com/jszaday/pi-bg/blob/main/DESIGN.md) sections 12 and 17 (17.1 lists each limitation with its reopen trigger) and the [issues](https://github.com/jszaday/pi-bg/issues).

## Security and privacy

Task output is written unencrypted to log files under the system temporary directory, in directories readable only by their owner (mode 0700, files 0600). The logs can contain secrets that a command prints, and the logs of finished tasks persist until retention cleanup (7 days by default). Project-level config (`.pi/pi-bg.json`) is read only when the project is trusted. To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Prior art

[DESIGN.md](https://github.com/jszaday/pi-bg/blob/main/DESIGN.md) surveys these and records what was borrowed: Claude Code's background tasks (the `run_in_background` shape and completion notifications), pi-background (wrapping the bash operations to hand off a live command), pi-patty-bg-tasks, pi-bg-bash (byte-offset output reads, log layout, orphan reaper) and richardgill's background-bash (30 s per-call auto-background default). pi-bg is a new implementation and shares no code with them. A longer write-up is in [docs/prior_art.md](https://github.com/jszaday/pi-bg/blob/main/docs/prior_art.md).

## Development

```
npm ci
npm run check
```

`npm run check` runs the typecheck and the unit tests.

Tests use Vitest and live under `test/`: `core/` for pure logic, `adapters/` for process and log adapters, `tools/` for schemas, `fakes/` for the shared test kit, and `arch.test.ts` for module-boundary checks. `npm run test:gated` runs tests that need a real Pi and are skipped by default.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT. See [LICENSE](LICENSE).
