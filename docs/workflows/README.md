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

With no flag it prints one snapshot of open pull requests: `CI Gate (dev)` for dev or `CI Gate` otherwise, and the Codex review of the exact head. It does not poll or check review threads, so it is not a merge verdict.

`--cancel-stale` cancels unfinished `ci.yml` and `cloud.yml` runs whose commit is no longer the branch head. The branch defaults to the current one. On the default branch only push runs are cancelled. Release and deploy runs are never touched. Cancelling a run on `main` leaves that commit unverified, so use `--dry-run` first. Undo with `gh run rerun <id>`.

## CI timings

Run `bun tools/ci/ci-report.ts --branch main --event push --limit 100` to sample the latest 100 CI pushes to `main`. Without flags the report includes pull requests and main runs. Slow files are ranked by the longest recorded duration for each path.

## Failed CI logs: `ci-failures`

```sh
bun tools/workflows/ci-failures.ts <failed-logs> [main-logs]
```

Point it at a folder with one saved log per failed job. It prints each failing test, type error, lint problem or unformatted file once, with the jobs that hit it. Give it a second folder of logs from `main` to mark each failure `new` or `also on main`. It reads files only and never contacts GitHub.

## Compare failures across PRs

Run `bun tools/workflows/ci-failure-clusters.ts 42:linux.log 43:windows.log` or pass `--input logs.json` with an array like `[{"pr":42,"log":"(fail) saves state"}]`. Use `-` as a file name for stdin. For live failed Actions jobs on open PRs use `--repo owner/name` with authenticated `gh`.

Each signature counts distinct PR numbers. A shared failure (two or more PRs) suggests checking trunk or fleet flakes before rerunning. An isolated failure appears on one PR. Add `--json` for the full signatures. Exit 0 means the report ran, even with matches. Exit 2 means invalid input or an incomplete read.

## Concurrency

| Runs                    | A newer run                                                      |
| ----------------------- | ---------------------------------------------------------------- |
| CI on a pull request    | cancels the older one (`cancel-in-progress: true`)               |
| Cloud on a pull request | cancels the older one                                            |
| CI on a push to `main`  | waits; the running one finishes, an older waiting one is dropped |
| Release, deploy         | waits                                                            |

Never rerun CI for an old pull request head: the rerun joins the pull request's group and cancels the new head's jobs.

## Which OS runs

`.github/workflows/ci.yml` picks jobs from the changed paths. Draft pull requests outside `dev` get the quick tier. Windows shards run for flagged and owner changes into `dev`, or when `tools/ci/windows-risk.ts` says the change can affect Windows. The native client jobs (Linux, Windows) run only for native changes. macOS jobs run nightly from `ci-macos-nightly.yml`, and packages are built twice a day from `ci-packages.yml`. See [CI tiers](../reference/ci-tiers.md).

On a pull request that changes code and is not a draft, CI Gate requires every configured regression covering the tested head to run in full, including after conflict resolution.

## Waking the Forge box

From the owner's automation repository:

```sh
node boxes/boxes-power.mjs wake --box forge-new
ssh boxes-forge
```

The box draws on a shared machine-hours budget, and `wake` refuses when it is spent.

## Integrate on dev and promote to main

Keep main as the default and the source of Canary and releases. After the dev CI
changes land, base normal and urgent pull requests on dev. Squash each once.
The base commit's policy classifies ready pull requests.

- Clean changes run PR title, lint, format, types, structure and affected Ubuntu tests.
- Flagged changes (such as broad or platform edits) run the usual PR suite plus Windows and packed tests.
- Owner changes (workflow, signing, release, guards or auth) require human approval and the flagged suite. Treat unknown classifications as owner.

Each dev push gets the main push suite. The owner starts the complete Linux,
Windows, macOS, packed, installer and native package run from a trusted checkout.
Set sha to the dispatch's 40-character head SHA even if dev has moved since.

```sh
gh workflow run ci.yml --ref dev
gh run list --workflow ci.yml --event workflow_dispatch --branch dev --json databaseId,headSha,status,conclusion
git fetch origin main dev
bun tools/workflows/promote.ts check "$sha"
bun tools/workflows/promote.ts advance "$sha"
```

Only the owner at a terminal advances main. Advance checks again and pushes
without force, so main can only move forward. A red run leaves main in place. Fix
forward on dev, dispatch again and name the newer green commit. Expedite an
urgent fix through the same path and dispatch immediately. Never skip a gate.

### Owner switch and rollback (POSIX shell)

Keep main protection unchanged. Create dev from main, then require `CI Gate (dev)`
and resolved conversations before retargeting. Leave force pushes disabled.

```sh
gh api -X POST repos/{owner}/{repo}/git/refs -f ref=refs/heads/dev -f sha="$(gh api repos/{owner}/{repo}/commits/main --jq .sha)"
echo '{"required_status_checks":{"strict":false,"checks":[{"context":"CI Gate (dev)","app_id":15368}]},"enforce_admins":true,"required_pull_request_reviews":null,"restrictions":null,"required_linear_history":true,"required_conversation_resolution":true}' | gh api -X PUT repos/{owner}/{repo}/branches/dev/protection --input -
gh pr list --base main --limit 1000 --json number --jq '.[].number' | while read -r n; do gh pr edit "$n" --base dev; done
```

Roll back in one step and stop using dev. Preserve any unpromoted commits.

```sh
gh pr list --base dev --limit 1000 --json number --jq '.[].number' | while read -r n; do gh pr edit "$n" --base main; done
```

Optional cleanup only after all dev work has reached main, reversing protection and creation.

```sh
gh api -X DELETE repos/{owner}/{repo}/branches/dev/protection
gh api -X DELETE repos/{owner}/{repo}/git/refs/heads/dev
```
