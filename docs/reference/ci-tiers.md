# CI tiers

Pull requests into `dev` and pushes to it use `CI Gate (dev)`. Owner changes, the `ci:windows` label, and edits under `native/` or `src/adapters/windows/` require Windows, native, packed checks and Speed. Ready code PRs into `dev` run eight Linux Node 24 shards. Other clean and flagged changes skip those jobs. Text edits use the base revision’s reuse check. On `dev`, the base SHA, policy class and labels must match. Draft PRs into `dev` use the quick tier. Each new push to `dev` cancels the previous run and runs without packed checks or `Verify Node 26 (windows-latest, tests)`, because the full run on `dev` before moving `main` runs those three shards. The trade-off is that a fault showing only on Windows with Node 26 is found before `main`, not right after the merge. Before moving `main`, start the full run on `dev` for Linux and Windows packed verification and require its green `CI Gate`. Full runs on `dev` skip all macOS jobs and the two darwin packages (`darwin-arm64`, `darwin-x64`). macOS tests stay in the nightly Mac run and the full run on `main`, and darwin packages stay in the package run and the full run on `main`.

Other runs use `CI Gate`. It requires success for each selected job
and a skip for each unselected job. Missing results, invalid selection flags,
and failed or cancelled required jobs fail the gate. The table and edit rules below describe pull requests outside `dev`.

| Event                            | Checks selected                                                                                                                      |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Draft pull request               | Quick runs structure, lint, formatting and typecheck. CI Gate asks the author to mark the PR ready.                                  |
| Ready documentation pull request | Changes, PR title, Structure guards, lint, formatting and typecheck.                                                                 |
| Ready code pull request          | The documentation checks plus both Linux Node 24 shards and Linux Speed. No macOS job. Packed tests only as described below.         |
| Merge group                      | The ready code checks except PR title. Changes reads the merge group's base and head.                                                |
| Push to main                     | All usual main checks, with conditional Windows comment admission.                                                                   |
| Nightly Mac run (20:30 UTC)      | The three macOS Node 24 source shards and the macOS native client. No package build. At most 3 macOS jobs run at once.               |
| Package run (01:00, 13:00 UTC)   | Pack artifact, Serve conformance, six packed test jobs and five native packages. It builds nothing if a run passed on main's commit. |
| Full run on `dev` (manual)       | Push checks, Linux and Windows packed tests, and Linux and Windows native packages. No macOS jobs or darwin packages.                |
| Full run on `main` (manual)      | Every job in `tools/ci/full-tier.ts`: push checks, all macOS jobs and all five native packages. A release accepts only this run.     |

Title and description edits share the pull request concurrency group. CI Gate
checks the title again and skips the other checks only when the newest other
CI run for this PR, base branch, head repository and commit completed successfully with a
green CI Gate. Missing or ambiguous results, including an unfinished run,
trigger normal checks. Base changes always run normal checks. Drafts keep
the quick tier and cannot pass CI Gate.

On main, Changes checks the 30 most recent successful main push CI runs,
newest first. It uses the first local commit at or behind the previous tip
on its ancestry chain. Windows comment admission skips only if no guard input
differs between that commit and the new tip, including changes carried through
failed or cancelled pushes. Missing history, no match or an unavailable API
keeps admission enabled. Manual full runs always include it.

Changes selects four Windows Node 24 source shards for ready code pull requests
and merge groups unless every changed path is on the Linux-only allowlist and
no Windows risk rule matches. The allowlist covers documentation, schemas, the
memory and store block directories, the contract directory, the core catalog,
config and trust directories, `src/index.ts`, `src/version.ts`, `test/contract`
and `test/version`. Unknown or new paths outside the allowlist select Windows.

The Comment guard has its own flag and runs for its own inputs.
Workflow and action files, CI tools, package manifests and lockfiles,
Bun and TypeScript configuration, and shared build inputs select both
Windows and the Comment guard.

Changes also selects one packed test job (Linux Node 24) and the Pack artifact
job it needs, through `tools/ci/packed-scope.ts`. A ready code pull request runs
them when it changes login, cloud or command start-up source, shipped files
outside `src/`, packaging tools, packed tests and their helpers, or the CI files
behind the job. CI Gate then requires both. Other `src/` changes meet the packed
tests in the next package run or full run.

Add `ci:main-jobs` to a ready pull request to run Speed main (Windows Node 24),
Verify main (Linux Node 26) and Verify Node 26 (Windows). It starts no macOS job
and no pack smoke. CI Gate requires the jobs to pass when selected. Adding or
removing the label reevaluates the selection.

Before a release, start the full run on `main` with
`gh workflow run ci.yml --ref main`. It takes no inputs, and it compares Speed
with the tested commit's first parent. At most 3 macOS jobs run at once: the
three source shards first, then the macOS native client with the two darwin
packages, then the two macOS packed jobs. The release workflow and the Cloud
deploy require every job of the latest full run, from its latest attempt, to be
present and successful at the approved commit. They take no other run.

For a `dev` to `main` promotion, `tools/workflows/promote.ts` checks a full
`workflow_dispatch` run on `dev` using the latest job results
(`jobs?filter=latest`), so `gh run rerun --failed` is accepted when every
required job succeeded for that exact run ID and commit at an attempt no later
than the run's. It does not require macOS jobs or darwin packages, and allows
them to be skipped only under their exact known names.

## Scheduled run reporter

`ci-scheduled-failure.yml` opens an issue when the nightly Mac run or a package
run ends in anything but success, and comments on that workflow's open issue if
there is one. It uses the built-in token and fails if GitHub does not confirm the
issue. Close the issue once a later run passes. GitHub sometimes drops a
scheduled run; no run then exists, so nothing is reported.

## Main and dev failure reporter

The owner or lead first confirms the reporter can create and read back one issue on the approved test authority and that a repeat creates no second issue. For production, issue a dedicated sessionless CI device credential on the existing tracker project via the admin `devices` route in [Cloud routes](cloud.md#routes). Set the Actions variables `FORGE_CI_CLOUD_URL` to the HTTPS authority origin and `FORGE_CI_CLOUD_PROJECT` to the project name. Add the issued bearer value as the Actions secret `FORGE_CI_DEVICE_TOKEN` last. Remove that secret and revoke the device by ID to deactivate.

Triage a `ci-main-breakage` issue within one day using the recorded run attempt and job outcomes. Keep its `ci-main-run:<run>:<attempt>` label through closure and credential rotation. If the reporter fails, check its Actions log and rerun it after fixing the cause. Reconciliation covers the preceding 24 hours, searching 32 days of runs to include attempts from GitHub's 30-day rerun window.
