# Workflows

One-command routines. Add one when friction recurs or a change makes work more than 2x faster: script it in `tools/workflows/` and list it in `AGENTS.md` in the same pull request.

## Before a push: `pr-preflight`

```sh
bun tools/workflows/pr-preflight.ts
bun tools/workflows/pr-preflight.ts --filter <pattern>
bun tools/workflows/pr-preflight.ts --all
```

Runs typecheck, lint, format check, then tests, and stops at the first failure, listing each skipped step as INCOMPLETE. Lint and format run at the Bun canary in `tools/bun-lint-version.json`, fetched by `bun x` if yours differs. The typecheck covers `cloud/`, so first run `bun install --frozen-lockfile` and `bun install --cwd=cloud --frozen-lockfile`.

- Default: `test:changed`, the tests that import files changed since your local `origin/main`, then the tests that read the source tree as text, listed in `tools/workflows/source-scans.ts`. Fetch first.
- `--filter`: build, then only the test files matching the pattern.
- `--all`: the whole `test` script. It is slow; CI remains the full gate.

It checks the working tree, so commit before you push. Exit 0 is PASS, 1 is FAIL, 2 is INCOMPLETE.

## CI state: `ci-drain`

```sh
bun tools/workflows/ci-drain.ts
bun tools/workflows/ci-drain.ts --cancel-stale --branch <name> --dry-run
bun tools/workflows/ci-drain.ts --cancel-stale --branch main
```

With no flag it prints one snapshot of open pull requests: `CI Gate` and the Codex review of the exact head. It does not poll or check review threads, so it is not a merge verdict.

`--cancel-stale` cancels unfinished `ci.yml` and `cloud.yml` runs whose commit is no longer the branch head. The branch defaults to the current one. On the default branch only push runs are cancelled. Release and deploy runs are never touched. Cancelling a run on `main` leaves that commit unverified, so use `--dry-run` first. Undo with `gh run rerun <id>`.

## CI timings

Run `bun tools/ci/ci-report.ts --branch main --event push --limit 100` to sample the latest 100 CI pushes to `main`. Without flags the report includes pull requests and main runs. Slow files are ranked by the longest recorded duration for each path.

## Failed CI logs: `ci-failures`

```sh
bun tools/workflows/ci-failures.ts <failed-logs> [main-logs]
```

Point it at a folder with one saved log per failed job. It prints each failing test, type error, lint problem or unformatted file once, with the jobs that hit it. Give it a second folder of logs from `main` to mark each failure `new` or `also on main`. It reads files only and never contacts GitHub.

## Concurrency

| Runs                    | A newer run                                                      |
| ----------------------- | ---------------------------------------------------------------- |
| CI on a pull request    | cancels the older one (`cancel-in-progress: true`)               |
| Cloud on a pull request | cancels the older one                                            |
| CI on a push to `main`  | waits; the running one finishes, an older waiting one is dropped |
| Release, deploy         | waits                                                            |

Never rerun CI for an old pull request head: the rerun joins the pull request's group and cancels the new head's jobs.

## Which OS runs

`.github/workflows/ci.yml` picks jobs from the changed paths. Draft pull requests get the quick tier. The Windows test shards run only when `tools/ci/windows-risk.ts` says the change can affect Windows. The native client jobs (Linux, Windows) run only for native changes. macOS jobs run nightly from `ci-macos-nightly.yml`, and packages are built twice a day from `ci-packages.yml`. See [CI tiers](../reference/ci-tiers.md).

## Waking the Forge box

From the owner's automation repository:

```sh
node boxes/boxes-power.mjs wake --box forge-new
ssh boxes-forge
```

The box draws on a shared machine-hours budget, and `wake` refuses when it is spent.
