# CI tiers

CI Gate is the required GitHub check. It requires success for each selected job
and a skip for each unselected job. Missing results, invalid selection flags,
and failed or cancelled required jobs fail the gate.

| Event                            | Checks selected                                                                                                                               |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Draft pull request               | Quick runs structure, lint, formatting and typecheck. CI Gate asks the author to mark the PR ready.                                           |
| Ready documentation pull request | Changes, PR title, Structure guards, lint, formatting and typecheck.                                                                          |
| Ready code pull request          | The documentation checks plus both full Linux Node 24 shards, Pack artifact and Linux Speed.                                                  |
| Merge group                      | The ready code checks except PR title. Changes reads the merge group's base and head.                                                         |
| Push to main or nightly          | All 17 verification jobs, Pack artifact, Structure guards, lint, formatting, typecheck, both Speed jobs, the Comment guard proof and CI Gate. |

Changes selects four Windows Node 24 source shards for ready code pull requests
and merge groups unless every changed path is on the Linux-only allowlist and
no Windows risk rule matches. The allowlist covers documentation, schemas, the
memory and store block directories, the contract directory, the core catalog,
config and trust directories, `src/index.ts`, `src/version.ts`, `test/contract`
and `test/version`. Unknown or new paths outside the allowlist select Windows.

A ready pull request also runs the installed-package tests once on Linux Node 24
(Verify packed) when it changes a published file, the packaging tools, a packed
test or a file that test names, or the CI files behind the job. The rule is in
`tools/ci/packed-scope.ts`. Published files include every source the package
build compiles. So a `cloud/` file selects it when `cloud/src/serve-bridge.ts` or
a packed test reaches that file through its imports; other `cloud/` files do not.

The Comment guard has its own flag and runs for its own inputs.
Workflow and action files, CI tools, package manifests and lockfiles,
Bun and TypeScript configuration, and shared build inputs select both
Windows and the Comment guard.

Add `ci:main-jobs` to a ready pull request to run Speed main (Windows Node 24),
Verify main, and Verify Node 26, including their pack smoke jobs. CI also selects
these jobs when the tested PR merge changes `ci.yml`, local Actions, `tools/`,
Node fixtures, pack smoke or integration tests, or package, lockfile, Bun, and
TypeScript build configuration. The jobs share Pack artifact and CI Gate requires
them to pass when selected. Adding or removing the label reevaluates the
selection.

The nightly caller runs at 03:17 UTC and compares Speed with the tested commit's
first parent. The release workflow requires full proof from the latest main push
attempt for the approved commit.

## Main failure reporter

The owner or lead first confirms the reporter can create and read back one issue on the approved test authority and that a repeat creates no second issue. For production, issue a dedicated sessionless CI device credential on the existing tracker project via the admin `devices` route in [Cloud routes](cloud.md#routes). Set the Actions variables `FORGE_CI_CLOUD_URL` to the HTTPS authority origin and `FORGE_CI_CLOUD_PROJECT` to the project name. Add the issued bearer value as the Actions secret `FORGE_CI_DEVICE_TOKEN` last. Remove that secret and revoke the device by ID to deactivate.

Triage a `ci-main-breakage` issue within one day using the recorded run attempt and job outcomes. Keep its `ci-main-run:<run>:<attempt>` label through closure and credential rotation. If the reporter fails, check its Actions log and rerun it after fixing the cause. Reconciliation covers the preceding 24 hours, searching 32 days of runs to include attempts from GitHub's 30-day rerun window.
