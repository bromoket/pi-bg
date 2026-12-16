# Contributing

pi-bg is maintained by one person, so review is best-effort. The design of record is [DESIGN.md](DESIGN.md); the overview is in the [README](README.md) and the reference in [docs/usage.md](docs/usage.md).

Everyone taking part in this project, in issues, pull requests and discussions, is expected to follow the [code of conduct](CODE_OF_CONDUCT.md).

## Before you open a pull request

- **Small and focused.** One logical change per pull request, and each commit builds and passes the checks on its own. Send groundwork (a refactor, a new interface) first.
- **No drive-by changes.** No unrelated cleanup, reformatting or tool churn in the same change.
- **Docs in the same change.** If behavior, configuration or a documented fact changes, update the docs in the same commit.
- **Don't edit `CHANGELOG.md`.** Describe the user-visible change in the PR description and a maintainer adds the entry when merging. This keeps open PRs from conflicting with each other.
- **A test that fails without the change.** A bug fix or behavior change comes with one.
- **No new runtime dependency without discussion.** Open an issue first.

## Checks

```
npm ci
npm run check
```

`npm run check` runs the typecheck and the unit tests. Tests use Vitest and live under `test/`: `core/` for pure logic, `adapters/` for process and log adapters, `tools/` for schemas, `fakes/` for the shared test kit, and `arch.test.ts` for module-boundary checks. Tests that need a real Pi are skipped by default (`npm run test:gated` runs them). A skipped test is not a pass: say in the pull request what skipped and why.

The gated suite runs the extension against a real Pi session (in-process faux provider, plus the real `pi` CLI in tmux for `test/gated/key`). CI runs the faux-provider part on every push and pull request in the non-required `gated` job, and the full suite weekly in `gated.yml`. Run it locally with `npm run test:gated` (needs `pgrep`, and tmux plus a `pi` on `PATH` or `PI_BIN` for the key test).

## Issues and logs

Scrub tokens, API keys, credentials and personal paths from every log, screenshot or command output you paste into an issue or pull request, and never include them even in part. Review what you are about to publish, including commit metadata. If you pasted a credential by accident, revoke it and do not repeat it publicly.

Report security problems privately, not in an issue: see [SECURITY.md](SECURITY.md).

## AI-assisted contributions

Contributions prepared with AI assistance are held to the same bar, because review checks the change, not how it was produced. You are accountable for every line you submit and should understand it well enough to defend it.

## Merging external PRs (maintainers)

Add the changelog entry from the PR description in a follow-up commit on `main`, or as a maintainer edit on the PR branch before merging. Also add or update the contributor's line in [CONTRIBUTORS.md](CONTRIBUTORS.md) at merge, following the criteria at its top. The maintainer's own PRs update `CHANGELOG.md` in the same change.

## Merging and license

Pull requests are rebase-merged to keep history linear. Contributions are accepted under the project's [MIT license](LICENSE) (inbound equals outbound); there is no contributor license agreement.
