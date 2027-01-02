# CI Queue and Runner Wait (forge-3408)

Measured from collected GitHub Actions data (`ci-runs.json`, 2026-12-31 to 2027-01-02) and workflow files in Git on top of the 14-day baseline in commit `38fe0e60a`. No CI files were changed.

## Sample and cancelled runs left out

| Workflow and kind | Finished runs taken | Cancelled left out | Notes |
| --- | ---: | ---: | --- |
| `ci.yml` PR (`event=pull_request`) | 20 (10 `base=dev`, 9 `base=null`, 1 `base=main`) | 40 | GitHub clears `base` for merged/closed PRs; `base=dev` table uses the 10 known-`dev` runs |
| `ci.yml` push to `dev` | 2 | 0 | Only 2 finished runs exist in the collected window |
| `ci.yml` push to `main` | 20 | 7 | Full main matrix (20 executed jobs, 9 skipped per run) |
| `cloud.yml` PR (`base=dev`) | 20 | 0 | All 3 jobs run in parallel (no `needs`) |
| `deploy-cloud.yml` | 0 | 0 | No runs in window |

Cancelled runs and skipped jobs are excluded from timing percentiles.

## Pull requests to `dev` (`ci.yml`, `base=dev`, n=10; 44 executed / 174 skipped jobs)

8 of these 10 runs failed in `Changes` (`0.2 min` runner-min each); 2 ran the full PR matrix (`80.9` and `83.8` runner-min).

| Metric | p50 (min) | p95 (min) | Max (min) |
| --- | ---: | ---: | ---: |
| Job queue (created to started) | 3.11 | 11.60 | 11.67 |
| Job run | 0.31 | 14.33 | 14.87 |
| Job total (created to completed) | 5.03 | 24.00 | 26.17 |
| Run wall (first job created to last done) | 4.22 | 24.49 | 27.23 |
| Longest `needs` chain (run only) | 0.23 | 15.12 | 15.18 |
| Longest `needs` chain (queue + run) | 4.21 | 24.47 | 27.22 |

Full-matrix PR-to-`dev` subset (n=2): job queue p50 `6.43` / p95 `11.63`, run p50 `2.14` / p95 `14.56`, wall p50 `24.18` / p95 `26.93`, chain run p50 `15.12` / p95 `15.18`.
Runner minutes by OS and Node (total across 10 runs / average per run): `windows / Node 24`: `101.8` (`10.2`/run, 8 jobs); `ubuntu / Node 24`: `57.1` (`5.7`/run, 10 jobs); `ubuntu / no setup-node`: `4.7` (`0.5`/run, 26 jobs). Total: `163.6` min (`80.9`–`83.8` per full PR run).

## Pull requests to `dev` (`cloud.yml`, `base=dev`, n=20; 60 executed jobs)

| Metric | p50 (min) | p95 (min) | Max (min) |
| --- | ---: | ---: | ---: |
| Job queue (created to started) | 5.11 | 16.91 | 24.33 |
| Job run | 2.52 | 5.14 | 5.37 |
| Job total (created to completed) | 7.57 | 18.83 | 24.87 |
| Run wall (first job created to last done) | 9.32 | 22.98 | 24.87 |
| Longest `needs` chain (run only) | 4.38 | 5.29 | 5.37 |

Runner minutes by OS and Node: `ubuntu / Node 24`: `149.3` total (`7.5`/run, 60 jobs; queue total `374.5` min).

## Pushes to `dev` (`ci.yml`, n=2; 40 executed / 18 skipped jobs)

| Metric | p50 (min) | p95 (min) | Max (min) |
| --- | ---: | ---: | ---: |
| Job queue (created to started) | 5.11 | 25.01 | 29.78 |
| Job run | 5.25 | 13.90 | 14.40 |
| Job total (created to completed) | 12.07 | 30.46 | 39.23 |
| Run wall (first job created to last done) | 40.83 | 40.95 | 40.97 |
| Longest `needs` chain (run only) | 14.40 | 14.63 | 14.65 |
| Longest `needs` chain (queue + run) | 34.96 | 39.54 | 40.05 |

Runner minutes by OS and Node (total across 2 runs / average per run): `windows / Node 24`: `117.8` (`58.9`/run, 14 jobs); `windows / Node 26`: `65.0` (`32.5`/run, 6 jobs); `ubuntu / Node 24`: `41.4` (`20.7`/run, 8 jobs); `ubuntu / Node 26`: `22.6` (`11.3`/run, 4 jobs); `ubuntu / no setup-node`: `2.6` (`1.3`/run, 8 jobs). Total: `249.4` min (`124.7`/run). Sum of job queue wait: `293.5` min across the 2 runs.

## Pushes to `main` (`ci.yml`, n=20; 388 executed / 192 skipped jobs)

| Metric | p50 (min) | p95 (min) | Max (min) |
| --- | ---: | ---: | ---: |
| Job queue (created to started) | 0.08 | 20.19 | 37.35 |
| Job run | 6.72 | 14.12 | 16.12 |
| Job total (created to completed) | 9.79 | 28.43 | 52.18 |
| Run wall (first job created to last done) | 16.39 | 39.12 | 52.83 |
| Longest `needs` chain (run only) | 15.17 | 16.05 | 16.38 |
| Longest `needs` chain (queue + run) | 16.38 | 39.11 | 52.82 |

Runner minutes by OS and Node (total across 20 runs / average per run): `windows / Node 24`: `1118.5` (`55.9`/run, 128 jobs); `windows / Node 26`: `669.6` (`33.5`/run, 60 jobs); `ubuntu / Node 24`: `457.1` (`22.9`/run, 80 jobs); `ubuntu / Node 26`: `259.2` (`13.0`/run, 40 jobs); `ubuntu / no setup-node`: `27.6` (`1.4`/run, 80 jobs). Total: `2532.1` min (`126.4` p50 / `134.3` p95 per run).

## Jobs running at once vs account limit

GitHub Actions docs (*Usage limits*, standard GitHub-hosted runners) set **20 concurrent jobs total** on GitHub Free (40 Pro, 60 Team, 500 Enterprise) and **5 concurrent macOS jobs** on Free, Pro, and Team (50 Enterprise).

Across all 62 runs in `ci-runs.json`:

- Peak running jobs at once: **20** (hit the Free account cap for `1.1 min`; peak queued + running was **57** at `2027-01-02T06:15:00Z`).
- Peak by OS: Ubuntu **10**, Windows **14**, macOS **0** (no macOS jobs ran in this sample).
- Active concurrency: p50 **10**, p95 **18**, p99 **19**.
- During the 57.8-minute window containing both `push` to `dev` runs (`05:53:26Z`–`06:51:14Z`), runners averaged **10.7 / 20** busy (`617.9` runner-min): `push:dev` used **249.4 min (40.4%)**, `push:main` **142.6 min (23.1%)**, `cloud.yml` PRs **130.7 min (21.2%)**, and `ci.yml` PRs **95.2 min (15.4%)**.
- When the cap hit 20/20 (`06:02:20Z`–`06:03:12Z`), `push:dev` held **10–11 of the 20 slots** while `ci.yml` PRs held only **1–2**.
- Effect on PR jobs (`ci.yml`, `base=dev` or `null`): overlapping a `push:dev` run pushed job queue wait from **0.03 min p50 / 1.34 min p95** (n=98) to **2.75 min p50 / 11.58 min p95** (n=49).

## Three changes that would cut push-to-green the most (from numbers only)

1. **Coalesce or trim `push` to `dev` runs (`ci.yml` line 33 uses `ci-dev-${{ github.run_id }}` with `cancel-in-progress: false`).**
   Each merge to `dev` launches the full 20-job `main` matrix (`124.7` runner-min) and never cancels older `dev` pushes. That took **40.4%** of all runner minutes in the merge window and pushed PR job queue p95 from **1.34 to 11.58 min**.
   - **Saves:** **~10 min wall on PR queue p95** during merges (up to **~26 min** on `push:dev` itself, whose run chain is `14.4` min but wall is `40.9` min) and **~124.7 runner-min** per dropped/coalesced `dev` push.
   - **Moves/drops checks?** Cancelling superseded `dev` pushes (`group: ci-dev`, `cancel-in-progress: true`) only skips intermediate commits (**no owner sign-off needed to drop obsolete work**). Running fewer jobs on `dev` pushes (relying on PR checks + `push` to `main`) **moves checks** and **needs the owner**.

2. **Trim `verify-windows` (4 shards) and `verify-node26` (3 shards) or run affected tests on Windows PRs.**
   Windows is **62%–73%** of all runner minutes (`50.9` min/full `dev` PR, `91.4` min/`dev` push, `89.4` min/`main` push) and `changes -> verify-windows -> ci-gate` is the critical path in **13 of 20** `push:main` runs and **7 of 10** full PR runs (`11.8`–`12.9` min p50 per shard).
   - **Saves:** **~15–25 runner-min** (**~3–6 min wall**) per full PR if Windows runs affected tests only (matching `verify-pr` on Ubuntu). Dropping `verify-node26` on `push:dev` saves **32.5 runner-min** per `dev` push.
   - **Moves/drops checks?** **Yes — needs the owner** to move non-affected Windows checks to `push` to `main` (or Node 26 checks off `dev`).

3. **Cut repeated shard setup steps and unnecessary `needs: changes` waits.**
   Across all 302 executed `verify` shards, non-test setup averaged **0.84–0.94 min per shard**: `bun-cache` (`0.24`), `journey-setup` (`0.19`), `checkout` (`0.09`), `setup-node` (`0.09`), `subsystem-scope` (`0.05`), `setup-bun` (`0.04`), job setup/post/trace (`0.15`). That is **~9.2–10.3 runner-min** per 11-shard `push` run and **~5.6 runner-min** per 6-shard full PR. Meanwhile, `Changes` holds every job via `needs: changes` for **0.42 min p50 / 1.09 min p95** on full PRs (`0.98 / 3.36` across all PRs), even though `pr-title`, `structure`, and `static` only need the diff for `scope != none` / `tier != quick` gating.
   - **Saves:** **~0.5–1.0 min wall** and **~5–10 runner-min** per full run by combining/slimming shard setup and letting independent checks run without waiting on `Changes`.
   - **Moves/drops checks?** **No** (same checks run; only if you skip `source-manifest` does coverage change).

## Not checked

- GitHub account plan tier (assumed GitHub Free cap of 20 total / 5 macOS; not verified via billing API because this machine has no GitHub sign-in).
- Exact base branch for the 9 `ci.yml` PR runs where GitHub returned `base: null`.
- macOS runner queues (`ci-macos-nightly.yml`) and `ci-packages.yml` (0 macOS jobs appeared in `ci-runs.json`).
- Job queue waits caused by other repositories under the same personal account.
- Per-test durations inside shards (not in `ci-runs.json`; covered in `38fe0e60a`).
- Actual speedups from merging shards or skipping `journey-setup` steps (not tested in CI).
