<p align="center"><img src="docs/assets/banner.png" alt="pi-bg: background tasks running behind the session" width="100%"></p>

# pi-bg

[![CI](https://github.com/jszaday/pi-bg/actions/workflows/ci.yml/badge.svg)](https://github.com/jszaday/pi-bg/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/@jszaday/pi-bg)](https://www.npmjs.com/package/@jszaday/pi-bg) [![license](https://img.shields.io/github/license/jszaday/pi-bg)](https://github.com/jszaday/pi-bg/blob/main/LICENSE)

Background tasks for the [pi coding agent](https://github.com/earendil-works/pi) (`pi-coding-agent`). Pi's built-in `bash` tool blocks the agent until a command ends, so a dev server, a long build or a slow test run either stalls the session or has to be killed. pi-bg moves a running command to the background while the agent keeps working, and gives the agent tools to check on it, wait for it and stop it.

## This fork: Linux pilot (bromoket/pi-bg, branch `bromo`)

Pi loads `src/pilot.ts`, which runs pi-bg with `PILOT_POLICY` (`src/pi/policy.ts`): the model gets `bash`, `bg_status`, `bg_output`, `bg_wait` and `bg_kill` of one task by id. There is no `bg_adopt`, `bg_write`/`stdin`, `bg_monitor`, `all` or custom signal, and no per-call handoff time: the foreground budget is the operator's (`bgTimeoutSeconds`, default 30 s). Operator limits come from `pi-bg.json`, for example `notify.delivery` `nextTurn` with `wake` false, `maxRunningTasks`, `output.maxLogBytes` and the new `output.maxTotalLogBytes` (0 = no total budget). Log files are opened without following symbolic links. The pilot is active only in Pi's interactive terminal: print, json and rpc runs keep the built-in bash (a background request is refused with the reason), and a pi-subagents child (`PI_SUBAGENT_CHILD=1`) registers nothing. `src/index.ts` keeps the upstream surface.

Version 0.4.0. POSIX only: Linux and macOS, not Windows.

## Why use it

- A dev server or watcher stalls the session -> start it in the background, or move it there with `ctrl+b`.
- A long build or test run blocks the agent -> commands that pass 30 seconds move to the background on their own.
- The agent polls or guesses whether a task finished -> it can read status and output, wait on tasks, and get a notification when one ends.
- Stray processes outlive a session -> tasks are cleaned up as a process group, and leftovers are reported rather than left unnoticed.

## Quick start

Requirements:

- pi 1.10.0 (the version tested)
- Node.js 22.19 or newer (the `engines` floor in `package.json`)
- Linux or macOS

```sh
pi install npm:@jszaday/pi-bg
```

Other install routes (git tag, git main, local checkout, project-local, one run) are in the [usage reference](https://github.com/jszaday/pi-bg/blob/main/docs/usage.md#install).

First minute:

- `ctrl+b` moves a running `bash` command to the background. In tmux, press it twice.
- `/bg` opens the shells panel; `/bg list` prints the tasks as text.
- `--no-bg` turns pi-bg off for a session.

Try it by asking the agent: "Start the dev server in the background, then check that it came up." It runs `bash` with `run_in_background`, gets a task id and a log path, then calls `bg_status` and `bg_output` to read the startup lines. Ask it to stop the server, or run `/bg kill all`.

To check it loaded without a model:

```sh
pi list
echo '{"type":"get_commands"}' | pi --mode rpc --no-session
echo '{"type":"prompt","message":"/bg list"}' | pi --mode rpc --no-session
```

The second command lists `bg` among the commands, and the third reports no background tasks.

## Using pelegate and pi-bg together

[pelegate](https://github.com/jszaday/pi-pelegate) delegates work to child pi sessions; [pi-bg](https://github.com/jszaday/pi-bg) runs shell commands in the background. Each works on its own. Installed together, they connect through pi-bg's versioned event contract on pi's event bus (`pi-bg:query` and `pi-bg:wake`; the contract is defined in [pi-bg's DESIGN.md](https://github.com/jszaday/pi-bg/blob/main/DESIGN.md), sections 8.5 and 18). Neither package imports the other, and removing either one leaves the other working as it does alone.

| Capability | pi-bg alone | pelegate alone | Both |
| --- | --- | --- | --- |
| Background shell tasks (`ctrl+b`, `bg_*` tools, `/bg`) | Yes | No | Yes, also in children that load the user's extensions |
| Delegate to child sessions, message peers | No | Yes | Yes |
| Owner sees a child's running background tasks | No | No | Yes, in `list_agents` and the status widget |
| A child that ends its turn with tasks running is asked once to wait for, stop or keep them | No | No | Yes |
| A child's result lists tasks still running, and its terminal stays open until they end (up to `delegation.closeOnResultHoldMs`, 5 minutes by default) | No | No | Yes |
| `bg_wait` ends early when pelegate delivers a message | No | No | Yes |

```sh
pi install npm:@jszaday/pi-bg
pi install npm:@jszaday/pi-pelegate
```

## Features

| Feature | What you get |
| --- | --- |
| Move to the background | `ctrl+b`, `/bg move`, `run_in_background`, and an automatic move after the operator's handoff time (`bgTimeoutSeconds` in `pi-bg.json` or `/bg timeout`, 30 s by default; the model cannot change it). [Keys](https://github.com/jszaday/pi-bg/blob/main/docs/usage.md#keys), [Tools](https://github.com/jszaday/pi-bg/blob/main/docs/usage.md#tools) |
| Check on a task | `bg_status` and `bg_output`: state, runtime, exit code, tail or incremental output, stdout or stderr. [Tools](https://github.com/jszaday/pi-bg/blob/main/docs/usage.md#tools) |
| Wait, stop, feed and watch | `bg_wait` (interruptible), `bg_kill`, `bg_write`, `bg_monitor`, `bg_adopt`. [Tools](https://github.com/jszaday/pi-bg/blob/main/docs/usage.md#tools) |
| Notifications | The agent hears when a task completes or fails, once per task. [Configuration](https://github.com/jszaday/pi-bg/blob/main/docs/usage.md#configuration) |
| Shells panel and `/bg` | A footer count, a live-output panel and text subcommands. [Commands](https://github.com/jszaday/pi-bg/blob/main/docs/usage.md#commands), [Shells panel](https://github.com/jszaday/pi-bg/blob/main/docs/usage.md#shells-panel) |
| Cleanup and leftovers | Process-group cleanup, a watcher that reaps tasks if pi dies, and a report of processes that outlived a task. [Limits](https://github.com/jszaday/pi-bg/blob/main/docs/usage.md#limits) |
| Configuration | A global and a trusted-project JSON file, flags and session overrides. [Configuration](https://github.com/jszaday/pi-bg/blob/main/docs/usage.md#configuration) |
| Events for other extensions | Versioned `pi-bg:task`, `pi-bg:query` and `pi-bg:wake` on `pi.events`. [Events](https://github.com/jszaday/pi-bg/blob/main/docs/usage.md#events-for-other-extensions) |

## Metrics

pi-bg has no benchmark yet, so the figures below are defaults and limits, not measurements. They are taken from [DESIGN.md](https://github.com/jszaday/pi-bg/blob/main/DESIGN.md) section 6 (they are settings, not measurements):

| Bound | Value |
| --- | --- |
| Automatic move to the background (`bgTimeoutSeconds`) | 30 s |
| Concurrent background tasks (`maxRunningTasks`) | 16 |
| One `bg_write` call | 64 KiB |
| Log retention (`output.logRetentionDays`) | 7 days |

The tests are unit tests (Vitest, `npm run check`) and a gated suite that runs the extension against a real pi session (`npm run test:gated`).

## Documentation

- [Usage reference](https://github.com/jszaday/pi-bg/blob/main/docs/usage.md): install routes, tools, commands, keys, configuration, limits, security
- [DESIGN.md](https://github.com/jszaday/pi-bg/blob/main/DESIGN.md): design of record and the config key table
- [Prior art](https://github.com/jszaday/pi-bg/blob/main/docs/prior_art.md)
- [CHANGELOG.md](https://github.com/jszaday/pi-bg/blob/main/CHANGELOG.md)
- [CONTRIBUTING.md](https://github.com/jszaday/pi-bg/blob/main/CONTRIBUTING.md)
- [Code of conduct](https://github.com/jszaday/pi-bg/blob/main/CODE_OF_CONDUCT.md) and [community contributors](https://github.com/jszaday/pi-bg/blob/main/CONTRIBUTORS.md)

## Status

Version 0.4.0, tested against pi 1.10.0, on Linux and macOS (Windows is not supported). CI runs the typecheck and unit tests on ubuntu and macOS; the gated tests against a real pi run weekly. To report a vulnerability, see [SECURITY.md](https://github.com/jszaday/pi-bg/blob/main/SECURITY.md). Task logs are written unencrypted under the system temporary directory. Bugs and open work are in the [issues](https://github.com/jszaday/pi-bg/issues).

## License

MIT. See [LICENSE](https://github.com/jszaday/pi-bg/blob/main/LICENSE).
