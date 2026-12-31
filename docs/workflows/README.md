# Workflows

One-command routines. Add one when friction recurs or a change makes work more than 2x faster: script it in `tools/workflows/` and list it in `AGENTS.md` in the same pull request.

## Before requesting review

Run `bun tools/workflows/review-ready.ts <pr> --head <40 hex> --brief <file>` for a read-only snapshot. Exit codes are 0 READY, 1 NOT_READY and 2 INCOMPLETE. Name the PR (`#123`) and full head in the brief. Use nonempty Markdown sections for Expected result, Edge cases and failures, Tests, Reused work, Scope, Risk cases, Acceptance and Evidence.

This does not replace CI or the merge gate, count rounds or authorize a reviewer. The dispatch guard still requires `Review fallback: codex-quota-exhausted <evidence>` for quota fallback.

## Collect review findings

Use the [shared brief](review-brief.md). Run `bun tools/workflows/review-findings.ts <pr> --head <40 hex> --answer <name>=<file> [--answer ...] [--ci-log <file> ...]` for one read-only JSON report. Ranges use the first line. Entries within three lines reference each other by one-based number. Missing locations in answers go to `unparsed`. Unresolved threads and failed tests count as blocking. Exit 2 means no report.

## Before a push: `pr-preflight`

```sh
bun tools/workflows/pr-preflight.ts
bun tools/workflows/pr-preflight.ts --affected
bun tools/workflows/pr-preflight.ts --filter <pattern>
bun tools/workflows/pr-preflight.ts --all
```

By default, typecheck, lint, format check, a build and the source scans all run, even if one fails. Some scans read the build. Lint and format run at the Bun canary in `tools/bun-lint-version.json`, fetched by `bun x` if yours differs. The typecheck covers `cloud/`, so first run `bun install --frozen-lockfile` and `bun install --cwd=cloud --frozen-lockfile`.

Leave tests to GitHub CI unless jobs have queued for over 10 minutes. Then choose one flag. Test steps, and the build that `--filter` needs, run only if every step before them passed.

- `--affected` adds `test:changed` for files changed since the pull request base on `origin` (otherwise `origin/main`). Preflight needs a named branch and working `gh` unless you set `GITHUB_BASE_REF` to the base branch by hand. Fetch first. It excludes the source scans listed in `tools/workflows/source-scans.ts` because they already ran.
- `--filter` replaces the source scans with only the test files matching the pattern.
- `--all` replaces the build and source scans with the whole `test` script. It is slow; CI remains the full gate.

It checks the working tree, so commit before you push. Exit 1 means any step failed, 2 means a step was incomplete and none failed, and 0 means all passed.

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

On a pull request that changes code and is not a draft, CI Gate requires every configured regression covering the tested head to run in full, including after conflict resolution.

## Waking the Forge box

From the owner's automation repository:

```sh
node boxes/boxes-power.mjs wake --box forge-new
ssh boxes-forge
```

The box draws on a shared machine-hours budget, and `wake` refuses when it is spent.
