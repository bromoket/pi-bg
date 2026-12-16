# Self-hosted CI on the Xeon (added 2026-12-15, updated 2026-12-16)

This fork of [jszaday/pi-bg](https://github.com/jszaday/pi-bg) runs its Linux CI on the Xeon as the shared, hardened
**`gha-public`** account, which serves every public repository (private repositories use `gha`).

**Labels:** `[self-hosted, linux, x64, xeon, public]`. One runner is registered per repository.

**What runs where**
- `.github/workflows/xeon.yml` (Xeon): the Linux jobs of `ci.yml` (typecheck, test on Linux, gated) and the nightly `gated.yml`. It runs on pushes to `main`, on pull requests
  from this repository's own branches, and on `workflow_dispatch` (input `ref` checks any branch, tag or commit
  of this repository, so the PR branches and the `bromo` integration branch can be checked too).
- **A pull request from a fork runs `xeon.yml` on `ubuntu-latest`** (the `runs-on` expression), so nobody
  else's code reaches the Xeon. Fork pull requests from outside collaborators also need approval before any
  workflow runs.
- Still on GitHub's runners: `ci.yml` stays enabled for its macOS test leg (it also repeats the Linux jobs on GitHub's runners until macOS moves). Upstream's workflow files are unchanged, so syncing with
  upstream never conflicts; a hosted duplicate is switched off with `gh workflow disable`, not edited.
- macOS and Windows move once the Xeon's `gha-mac` and `gha-win` VMs take public jobs.

**One job at a time.** Every CI job on the Xeon, from every repository, takes one host-wide slot before its
first step. A job that finds it taken logs `Xeon CI queue: another job is running on this host; waiting for it
to finish...`. GitHub counts that wait against the job's `timeout-minutes`, so jobs here allow 180 minutes and
each step has its own tight `timeout-minutes`.

**What a job gets**
- Tools on PATH: `bun`, `node` 26, `gh`, `uv`, `python3` (3.12, plus 3.13–3.15), `nix`, rootless `podman`,
  `git`, `gcc`, `cmake`, `make`, `jq`, `shellcheck`, `tmux`. `actions/setup-node` and friends install into
  the account's tool cache without root.
- 8 GB / 6 CPUs per job; all runners together are capped at 10 GB / 8 CPUs, so production keeps headroom.

**What a job cannot do**
- No sudo, no Docker (`services:`, `container:` and Docker actions fail), no systemd access, no deploy rights.
- Network: internet only. The LAN, the tailnet (100.64.0.0/10), Docker networks and link-local addresses are
  blocked; loopback works.
- The account is shared and persistent: global installs go to `$RUNNER_TEMP`, and credentials never leave it.

**Rollback.** `gh workflow enable` the disabled upstream workflow and revert the commit that added `xeon.yml`;
the runner is removed with `xeon-runner remove` after the operator stops it.
