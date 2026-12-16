# Changelog

## Unreleased

## [0.4.0] - 2026-12-16

- Changed: the README is now a short overview with the same outline as pelegate's (why, quick start, using the two together, features, metrics, status). The tools, commands, shells panel, keys, configuration, limits, security and prior-art reference moved to docs/usage.md, and the development notes to CONTRIBUTING.md. The old text on pelegate was corrected: pelegate reads running tasks through `pi-bg:query` and emits `pi-bg:wake`; it does not use `pi-bg:task`.

- Added: the environment variable `PI_BG_LEFTOVERS` (`report` or `stop`) sets the `leftovers` setting above both config files, so a host that launches Pi, such as pi-pelegate starting a child agent, can choose the policy for that process. Unset or empty changes nothing; an invalid value warns once and the config value is kept (DESIGN section 18.1, #54).

- Changed: tasks that end at the same time, or while a process-table read is running, share one leftover scan instead of one full read each (#63).

- Fixed: a log file or session directory that is a symbolic link is refused instead of followed, so a link planted in a shared `output.logDir` cannot redirect task output into another file. Log files are opened with `O_NOFOLLOW`; the task then runs on its in-memory output, as for any other log error. Windows has no `O_NOFOLLOW`, so there only the session directory is checked. The default log directory was already checked.

- Fixed: a process-table read that outlives its 2.5 s bound is no longer overlapped by the next one; later sampler ticks are skipped and exit scans wait for it. A read that times out is a miss (a skipped tick is not), and pi-bg warns only after `leftoverScanMisses` misses in a row (new setting, default 3), so one slow read no longer raises the warning. A read that never finishes is abandoned after `leftoverScanAbandonMs` (new setting, default 30000) so later reads are not blocked behind it. The warning now says that pi-bg keeps reading (#62).

- Fixed: with `notify.delivery` `nextTurn`, interrupting the agent (Esc) no longer sends a second copy of a task notice that Pi already holds for the next prompt; the next prompt carries it once. Notices sent as `steer` or `followUp` and lost to Esc are still redelivered once.

- Fixed: on Linux the leftover sampler no longer reads every process's `/proc/<pid>/cmdline`, and the exit scan reads it only for processes that can be reported. A few processes mapping and unmapping memory heavily made those reads wait, so scans overran their 2.5 s bound and pi-bg warned that the process table could not be read (#61).

- Fixed: `run_in_background` starts go through Pi's bash setup like foreground calls, so both get the same `shellCommandPrefix`, working directory and session environment (`PI_SESSION_ID`, `PI_PROVIDER`, `PI_MODEL`). Before, an explicit background start ran with Pi's own process environment, which in a Pi started from another Pi session names the outer session. A call that is already aborted, or whose `timeout` is not a positive number of seconds up to 2,147,483.647 (Pi's own limit), now starts nothing in either mode.

- Fixed: on Linux the identity check of an adopted task or a leftover reads only `/proc/<pid>/stat`, as documented. It also read `cmdline`, which waits on the target's memory-map lock, so polling a process that maps and unmaps memory heavily froze the session for up to seconds at a time (#60).

## [0.3.0] - 2026-12-12

- Changed: tested against Pi 1.10.0 (the lockfile and the gated suites).
- Internal: dependency updates (cross-spawn, ws, vitest, Pi dev dependency, setup-node action); the published package still has no runtime dependencies.
- Compatibility: all changes since 0.2.0 are additive or fixes; nothing is breaking.
- Changed: recurring tool texts are shorter (#52). After the session's first handoff, a `run_in_background` result is one line plus any output and the log path; only the first handoff repeats the follow-up tools and the working-directory note, and "No output yet." is gone. Notifications drop "Use bg_output with id … for more."; `bg_wait` says "Wait finished after Ns." and gives no tail for a task whose sent notification carried the same tail (it says "output in its notification"); `bg_output` names the log only when the output was cut; the `bg_monitor` result is one sentence, with its caveats in the tool description; the leftover report explains each kind once instead of on every pid, and leaves where a job's later output goes to the `bg_adopt` description.
- Added: pi-bg publishes task lifecycle events (`pi-bg:task`: started, backgrounded, ended) and answers a running-task query (`pi-bg:query`) on Pi's shared event bus `pi.events`, so other extensions such as pi-pelegate can tell whether background tasks are running; the query is not answered when pi-bg is disabled or inactive (DESIGN section 18, #39).
- Fixed: `bg_wait` now ends with `user_message` when Pi already holds a queued steer or follow-up at wait start, and notices one queued mid-wait within 500 ms, even with no `input` event (#19). A queued state ends one wait, not every repeat, until the next turn starts.
- Added: the `pi-bg:wake` event (`{v: 1, source?, reason?}` on `pi.events`) ends active `bg_wait` calls, so another extension can wake a waiting agent after queueing a message (for example a child agent's question). Pi's own queue does not report such messages (#4, partly; the Pi-side gap remains).
- Added: the `bg_adopt` tool turns a process reported as outliving a finished task into a background task (task id and pid from the report). pi-bg re-reads the process and requires the same pid and start time, so a reused pid is refused. The task has a status, `bg_kill` with the usual grace period and cleanup at shutdown (also for a process that left the group); a job started with `&` reads the original task's log, which keeps receiving what the job prints while it holds that task's stdout or stderr (a job that redirects its output writes elsewhere), an escaped process has no readable output, and the exit code is always unknown because pi-bg is not the parent. `bg_kill` signals only the adopted pid. A leftover can be adopted until the end of the agent's next turn after the report (a 60 second timer when the report did not reach the agent) (#46).
- Added: setting `leftovers` (`report` or `stop`, default `report`, which keeps today's behavior): `stop` sends SIGTERM to a reported leftover nobody adopted when its window closes (never to one the agent was not shown), then SIGKILL after `kill.termGraceMs`, re-checking pid and start time before each signal (#46).
- Added: when a task ends, pi-bg reports the processes that outlived it, both jobs still in the task's process group (started with `&`) and, best effort, descendants that left it (`setsid`, daemons), in the task's notification, in `bg_status` and in the `leftovers` field of the status result. Report only: nothing new is killed. Escaped processes are found by one shared sampler (every 2 seconds while a task runs), so quick double forks are missed; jobs in the group of a killed or timed-out task are not reported. Reads `/proc` on Linux and `ps` elsewhere; warns once if the process table is unreadable; a foreground command's result includes the report when the scan finishes within 250 ms (#40).
- Fixed: a job a task starts with `&` no longer dies from SIGPIPE on its first write after the task exited; pi-bg keeps reading the task's pipes into its log until the job closes them or ends, the task is killed, or the session ends (#47).
- Fixed: a rejected `drained` no longer leaves an unhandled rejection and still ends the drain, evicts and closes the log; finished tasks still draining now count toward the 50-task ring limit, so older rings are evicted and only over-limit draining ones are held until their drain ends (#50).

## 0.2.0 - 2026-11-10

- Changed: the npm package is named `@jszaday/pi-bg`, because npm rejected `pi-bg` as too similar to the existing package `ping`; install with `pi install npm:@jszaday/pi-bg`. The git source and the extension itself are unchanged.
- Changed: the shells panel lists running shells first, then finished ones, newest first within each group, the same order `bg_status` uses.
- Changed: the shells panel is drawn as a rounded box with themed border, an accent marker and highlighted background on the selected row, and a dim hint line; the detail output area is three lines shorter to make room for the frame.
- Added: `bash` takes `stdin: true` to give a command a writable stdin, and the new `bg_write` tool writes to it (up to 64 KiB per call; `eof` closes stdin). Without `stdin` a task's stdin stays closed as before; the fallback runner rejects `stdin`, and writing to a task without stdin or one that has ended returns an explanation (#6).
- Fixed: a long session no longer keeps an output ring for every finished task; only the newest 50 do, and `bg_status` and `bg_output` read older tasks from their log files (#12).
- Fixed: `/bg tail` now shows the log tail of a finished task whose output was released from memory, and says so when that log is missing or unreadable (#26).
- Added: setting `lifecycle.keepOnReload` (default `false`): when `true`, `/reload` keeps running background tasks alive and the reloaded extension adopts them; quit, `/new`, resume, fork and Pi crashes still stop every task (#2).
- Added: a shells panel in the terminal UI (#15). With an empty editor, Down highlights the footer shell count and Enter opens the panel; `/bg` with no argument opens it too, while `/bg list` and RPC, print and json modes keep the text list. The panel lists tasks with live detail output and `x` to kill the selected shell.
- Changed: Down is captured only when pi-bg can confirm the editor has focus (no overlay, dialog or autocomplete menu); not yet run against a real Pi.
- Added: the `bg_monitor` tool turns new output lines of a running task into batched notifications, optionally filtered by a `grep` regex, so the agent can wait for specific output instead of polling `bg_output`; it stops after `max_notifications` messages (default 10) or when the task ends, and monitor messages are neither redelivered nor carried across a reload (call `bg_monitor` again on a kept task afterwards) (#7).
- Security: the default log directory (`<tmpdir>/pi-bg-<uid>`) is now checked before use: a symbolic link, a non-directory or a directory owned by another user is refused with a message naming the fix, and a loose mode on our own directory is tightened to 0700 (#22).
- Added: `bg_kill` takes an optional `signal` (`INT`, `HUP`, `TERM`, `QUIT`, `USR1`, `USR2` or `KILL`; default `TERM`) for programs that shut down cleanly only on one of them; SIGKILL still follows after the grace period unless `KILL` is chosen. The fallback runner accepts only `KILL` and rejects other signals with an explanation (#10).
- Fixed: session shutdown now ends an active `bg_wait` (result `aborted`) and clears its timer instead of leaving it running (#13).
- Fixed: `bg_wait` now ends at once with `user_message` when the user's steer or follow-up was queued before the wait started (for example while the model was streaming), instead of running until its timeout (#19).
- Fixed: the move key now goes to the editor (cursor-left for `ctrl+b`) when the editor holds text, so editing a prompt during a foreground command works; with an empty editor it still moves the task (#11).

## 0.1.1 - 2026-11-09

- Fixed: a background job started with `&` inside a task is now killed at session shutdown and after a Pi crash, instead of surviving as an orphan (#18).
- Fixed: log cleanup now deletes only directories pi-bg created (those with an `owner.pid`), so unrelated directories under a custom `output.logDir` are kept; a relative `output.logDir` is rejected with a warning (#20).
- Fixed: config read errors, invalid JSON, log-cleanup failures and `kill_not_exited` now report their own cause and action, and `kill_not_exited` no longer mentions SIGTERM for the fallback runner (#21).
- Fixed: the `key` setting is validated and normalised (case, `-` as a separator); an invalid value warns and falls back to `ctrl+b`, and the hint shows the key in effect (#14).
- Changed: tested against Pi 1.5.1 (the dev dependency and the live gated suite).
- Security: dev-dependency updates for undici and minimatch; no runtime dependency is affected, because the published package has none (Pi, Pi TUI and typebox are peer dependencies only).
- Internal: CI runs the live (gated) test subset on every push and the full set weekly.

## 0.1.0 - 2026-11-09

- `bash` tool replaces the built-in: runs commands in the background with `run_in_background`, moves a call to the background after `bg_timeout` seconds (default 30, `0` disables), and accepts `notify` and `description` per call.
- Move a running command to the background with `ctrl+b` (rebindable with `key` in `pi-bg.json`) or with `/bg move`; double-press in tmux.
- The footer shows `k shells` while background tasks run; the widget below the editor is gone.
- The foreground hint, beneath the tool call's "Elapsed" line, shows a countdown to the automatic handoff, and `ctrl+b ctrl+b` under tmux or herdr.
- `bg_status` lists running tasks first (most recent first), hides finished ones unless `include_finished` is true, and pages with `limit` (default 10) and `offset`.
- `bg_status`, `bg_output`, `bg_wait` and `bg_kill` tools for listing, reading output, waiting (interruptible by a user message or Esc) and stopping background tasks.
- `/bg` command: list, tail, kill, and session-only `timeout` and `notify` overrides.
- Notifications when a task ends, delivered as a steer, follow-up or next-turn message, with per-task levels `off`, `error` and `done`.
- Configuration from global `pi-bg.json` and project `.pi/pi-bg.json` (project file only when trusted), and flags `--bg-timeout`, `--bg-notify` and `--no-bg`.
- Output logs under the system temporary directory, with per-task size cap and retention cleanup.
- All background tasks stop when the session shuts down, including `/reload`.
- POSIX only; inactive with a message on Windows.
