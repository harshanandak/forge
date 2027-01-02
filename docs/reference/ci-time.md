# CI Time Baseline (forge-3408)

Measured 2027-01-02 over the prior 14 days (2026-12-19 to 2027-01-02) using read-only GitHub Actions API calls (148/150 budget) and a local `node dist/bin/forge.js --version` benchmark. Cancelled runs are excluded from timing percentiles and counted separately.

## 1. Run and job times (last 14 days)

Window totals: `ci.yml` had 2,500 `pull_request` runs (400 most recent inspected; GitHub clears `pull_requests[]` for merged/closed PRs, so base branch is known for 48 open/matching runs: 16 to `main`, 32 to `dev`), 760 `push` runs to `main` (100 most recent inspected, 25 sampled), 23 `workflow_dispatch` full runs (15 sampled), 15 `ci-macos-nightly.yml` runs (10 sampled), and 16 `ci-packages.yml` runs (10 sampled).

| Bucket                                 |                   Runs measured | Cancelled (in sample) | Runner min p50 / p95 / max | Wall to CI Gate p50 / p95 |
| -------------------------------------- | ------------------------------: | --------------------: | -------------------------- | ------------------------- |
| PR to `main`                           |                               9 |               7 of 16 | 74.3 / 84.3 / 84.3         | 21.8 / 40.3 min (n=9)     |
| PR to `dev`                            | 9 (1 full, 8 failed in Changes) |              14 of 32 | 0.2 / 77.6 / 77.6          | n/a                       |
| Push to `main`                         |              25 (of 760 in 14d) |             39 of 100 | 126.5 / 135.1 / 138.8      | 19.7 / 32.3 min (n=25)    |
| Full (`workflow_dispatch`)             |                      15 (of 23) |               3 of 23 | 170.6 / 195.9 / 195.9      | 52.4 / 205.1 min (n=15)   |
| Nightly macOS (`ci-macos-nightly.yml`) |                      10 (of 15) |               0 of 15 | 26.3 / 153.6 / 153.6       | n/a                       |
| Packages (`ci-packages.yml`)           |                      10 (of 16) |               0 of 16 | 38.9 / 43.4 / 43.4         | n/a                       |

Among the 400 recent PR runs, 163 (40.8%) were cancelled; 179 passed, 49 failed, 9 were queued/pending.

### PR to `main` (9 non-cancelled runs)

| Job                                               |   n | Wait p50 / p95 (min) | Run p50 / p95 (min) |
| ------------------------------------------------- | --: | -------------------- | ------------------- |
| Verify (`windows-latest`, Node 24, tests)         |  36 | 3.40 / 15.78         | 11.83 / 16.15       |
| Verify affected (`ubuntu-latest`, Node 24)        |  18 | 5.10 / 25.07         | 9.37 / 13.92        |
| Comment guard (`windows-latest`, Node 24)         |   4 | 1.62 / 8.83          | 4.88 / 6.12         |
| Verify packed affected (`ubuntu-latest`, Node 24) |   5 | 1.53 / 7.07          | 3.52 / 3.57         |
| Speed (`ubuntu-latest`, Node 24)                  |   9 | 2.72 / 15.37         | 1.02 / 1.15         |
| Structure guards                                  |   9 | 2.78 / 8.18          | 0.75 / 0.87         |
| Pack artifact                                     |   5 | 2.90 / 27.02         | 0.47 / 0.52         |
| Lint and format                                   |   9 | 1.97 / 3.75          | 0.35 / 0.43         |
| Changes                                           |   9 | 0.82 / 5.77          | 0.25 / 0.37         |
| CI Gate                                           |   9 | 0.62 / 5.15          | 0.05 / 0.08         |
| PR title                                          |   9 | 1.33 / 14.93         | 0.03 / 0.05         |

### PR to `dev` (9 non-cancelled runs; 8 failed in `Changes`, 1 ran full PR matrix)

| Job                                               |   n | Wait p50 / p95 (min) | Run p50 / p95 (min) |
| ------------------------------------------------- | --: | -------------------- | ------------------- |
| Verify (`windows-latest`, Node 24, tests)         |   4 | 3.87 / 5.93          | 11.55 / 14.87       |
| Verify affected (`ubuntu-latest`, Node 24)        |   2 | 5.77 / 7.48          | 9.97 / 11.25        |
| Verify packed affected (`ubuntu-latest`, Node 24) |   1 | 4.57 / 4.57          | 3.80 / 3.80         |
| Speed (`ubuntu-latest`, Node 24)                  |   1 | 7.28 / 7.28          | 0.80 / 0.80         |
| Structure guards                                  |   1 | 6.70 / 6.70          | 0.77 / 0.77         |
| Pack artifact                                     |   1 | 3.05 / 3.05          | 0.53 / 0.53         |
| Lint and format                                   |   1 | 7.42 / 7.42          | 0.28 / 0.28         |
| Changes                                           |   9 | 1.67 / 6.77          | 0.18 / 0.27         |
| PR title                                          |   1 | 2.30 / 2.30          | 0.07 / 0.07         |
| CI Gate (dev)                                     |   9 | 1.47 / 3.17          | 0.05 / 0.08         |

### Push to `main` (25 sampled non-cancelled runs)

| Job                                           |   n | Wait p50 / p95 (min) | Run p50 / p95 (min)   |
| --------------------------------------------- | --: | -------------------- | --------------------- |
| Verify (`windows-latest`, Node 24, tests)     | 100 | 2.72 / 13.38         | 12.22 / 16.05         |
| Verify Node 26 (`windows-latest`, tests)      |  75 | 1.10 / 13.08         | 10.62 / 13.75         |
| Verify (`ubuntu-latest`, Node 24, tests)      |  50 | 1.40 / 10.53         | 10.28 / 13.97         |
| Verify main (`ubuntu-latest`, Node 26, tests) |  50 | 1.77 / 12.33         | 6.28 / 9.22           |
| Comment guard (`windows-latest`, Node 24)     |  13 | 0.58 / 13.28         | 4.68 / 5.93           |
| Speed main (`windows-latest`, Node 24)        |  25 | 0.07 / 8.48          | 2.52 / 2.78           |
| Native client (`windows-latest`)              |  25 | 1.03 / 14.75         | 2.45 / 3.02           |
| Native client (`ubuntu-latest`)               |  25 | 0.95 / 9.88          | 1.13 / 1.40           |
| Speed (`ubuntu-latest`, Node 24)              |  25 | 0.22 / 12.35         | 0.92 / 1.17           |
| Structure guards                              |  25 | 1.67 / 12.23         | 0.77 / 0.87           |
| Lint and format                               |  25 | 0.45 / 9.57          | 0.40 / 0.47           |
| Changes / CI Gate                             |  25 | 0.12 / 2.75–5.50     | 0.05–0.18 / 0.08–0.28 |

### Full (`workflow_dispatch`, 15 runs) and scheduled runs

Top jobs in `workflow_dispatch`: Windows Node 24 verify (n=60, wait 5.33/43.03, run 10.95/14.77), Windows Node 26 verify (n=45, wait 8.40/31.50, run 8.72/10.97), Ubuntu Node 24 verify (n=30, wait 3.18/27.67, run 8.38/11.08), macOS Node 24 verify (n=40, wait 3.62/31.73, run 7.60/11.45), Windows packed Node 24/26 (n=15 each, run 7.22–7.23/8.27–8.73), Comment guard (n=15, run 5.83/12.25), Ubuntu Node 26 verify (n=30, run 4.92/8.67), macOS packed Node 24/26 (n=12–13, run 3.63–3.92/4.55–5.45), Native packages win32 (n=15, run 3.50/3.95).

In `ci-macos-nightly.yml` (10 runs): `mac / Verify main (macos-latest, Node 24, tests)` n=17, wait 5.03/27.92, run 7.67/13.88; `mac / Native client on macOS` n=5, wait 5.03/5.73, run 1.53/1.82. (Earlier runs in the 10-run sample ran the full `nightly` matrix.)

In `ci-packages.yml` (10 runs): Windows packed Node 24/26 run 7.30–8.07/8.45–9.00 min; macOS packed Node 24/26 run 3.50–4.72/4.87–5.07 min; Ubuntu packed Node 24/26 run 2.48–2.90/3.35–3.38 min; Native packages win32 3.43/4.38, darwin-arm64 2.28/2.70, linux-x64 1.33/1.60, linux-arm64 1.20/1.38, darwin-x64 1.00/1.08 min.

## 2. Cache hit rates (20 runs, 323 job logs)

Parsed top-level job logs across 6 PR-to-`main`, 1 full PR-to-`dev`, 8 push-to-`main`, 3 `workflow_dispatch`, 1 nightly macOS, and 1 packages run.

| Cache step                                                          | Primary key hits | Restore-key hits | Misses | Saved | Notes                                                                                                                                                 |
| ------------------------------------------------------------------- | ---------------: | ---------------: | -----: | ----: | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun-cache` (`bun-v2-<os>-<arch>-<lock>-<extra>`)                   |              534 |               11 |      0 |     3 | 98.0% exact, 100.0% with fallback; `actions/cache` emits two hit lines in some post-step logs, so counts represent log events rather than unique jobs |
| `setup-node` npm cache (Windows, `cache-dependency-path: bun.lock`) |               91 |               93 |      4 |     0 | 4 explicit `npm cache is not found` misses                                                                                                            |

## 3. Slowest five test files per system

From 33 downloaded `ci-record-*` artifacts across passing `workflow_dispatch` run `52888743193` (22 artifacts, all 3 OSes) and `push` run `53254774059` (11 of 13 artifacts downloaded, Linux + Windows; stopped at 148 API calls).

| System  | #1 (max / avg s, n)                                                               | #2                                                                        | #3                                                                       | #4                                                                   | #5                                                                                     |
| ------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Windows | `test/assembly/agent-config/sync.integration.test.ts` (529.0 / 415.4, n=4)        | `test/blocks/l7-work/lane-close.integration.test.ts` (368.1 / 316.0, n=4) | `test/assembly/cloud-authority.integration.test.ts` (220.8 / 194.1, n=4) | `test/assembly/cloud-retry.integration.test.ts` (208.0 / 144.5, n=4) | `test/assembly/agent-config/settings-carrier.integration.test.ts` (200.1 / 200.1, n=1) |
| macOS   | `test/assembly/agent-config/sync.integration.test.ts` (118.6, n=1)                | `test/assembly/agent-config/orientation.integration.test.ts` (114.9, n=1) | `test/blocks/l7-work/lane-close.integration.test.ts` (101.3, n=1)        | `test/assembly/cloud-authority.integration.test.ts` (92.8, n=1)      | `test/assembly/cloud-retry.integration.test.ts` (84.8, n=1)                            |
| Linux   | `test/assembly/agent-config/orientation.integration.test.ts` (137.6 / 108.7, n=3) | `test/assembly/cloud-retry.integration.test.ts` (113.2 / 97.8, n=3)       | `test/assembly/cloud-authority.integration.test.ts` (96.4 / 81.4, n=3)   | `test/tools/cli-speed.integration.test.ts` (87.2 / 71.0, n=3)        | `test/assembly/agent-config/apply.integration.test.ts` (76.0 / 69.7, n=3)              |

## 4. Node compile cache benchmark

Measured on Windows with Node `v24.18.0`, running `node dist/bin/forge.js --version` (`0.0.18`) after one `bun run build`. Each run used a fresh private `HOME`/`USERPROFILE`/`FORGE_HOME`/`FORGE_DEVICE_ROOT` temp directory.

| Mode (n=20 each)                                    | Min (ms) | Q1 (ms) | Median (ms) | Q3 (ms) | IQR (ms) | Max (ms) | Mean (ms) |
| --------------------------------------------------- | -------: | ------: | ----------: | ------: | -------: | -------: | --------: |
| Without `NODE_COMPILE_CACHE` (set 1)                |    118.6 |   124.0 |       127.6 |   129.6 |      5.6 |    136.1 |     127.5 |
| Without `NODE_COMPILE_CACHE` (set 2)                |    108.6 |   120.5 |       126.5 |   130.2 |      9.7 |    151.9 |     127.0 |
| With `NODE_COMPILE_CACHE` (cold, empty dir per run) |    122.3 |   127.2 |       138.6 |   156.4 |     29.1 |    179.7 |     141.3 |
| With `NODE_COMPILE_CACHE` (warm, pre-populated dir) |    114.3 |   118.6 |       126.0 |   193.3 |     74.7 |    353.5 |     155.7 |

Result: `NODE_COMPILE_CACHE` adds ~11 ms median overhead cold and saves only ~0.5–1.6 ms median warm while increasing tail variance (IQR 74.7 ms vs 5.6–9.7 ms). Not a meaningful win for Windows CLI startup on Node 24.18.

## 5. Top 5 changes by expected minutes saved per PR

|   # | Change                                                                                                                                                              | Est. saved / PR                                                                      | Evidence                                                                                                                                                      | What it stops checking                                                                                              |
| --: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
|   1 | Run `Verify (windows-latest)` affected tests on PRs instead of full 4-shard matrix when `pr-source-manifest` lists affected files (mirroring `verify-pr` on Ubuntu) | ~15–25 runner min (3–6 min wall)                                                     | `verify-pr` runs affected tests on Ubuntu (`9.4 min` p50, 2 shards) while `verify-windows` runs the full suite (`11.8 min` p50, 4 shards) on every code PR    | Non-affected tests on Windows during PR; still covered by `push` to `main` (which runs full 4-shard Windows matrix) |
|   2 | Cut Windows Node 24 test wall time by fixing or splitting the top 2 process-heavy files (`sync.integration.test.ts`, `lane-close.integration.test.ts`)              | ~6–12 runner min (3–5 min wall)                                                      | Windows Verify consumes 4×11.8 = 47.3 runner min/PR (63% of 74.3 total); those two files alone average 415 s and 316 s on Windows vs 119 s and 101 s on macOS | Nothing (same assertions, fewer redundant spawns or finer split)                                                    |
|   3 | Cancel superseded runs sooner and skip full job fan-out on draft/re-pushed PRs                                                                                      | ~0 on final run; cuts ~40% wasted queue/wait (p95 wait is 15–25 min on PR to `main`) | 163/400 PR runs (40.8%) and 39/100 `push` runs (39.0%) were cancelled; queue waits hit 25 min p95 on Ubuntu and 15.8 min p95 on Windows                       | Nothing (only superseded commits)                                                                                   |
|   4 | Fix Windows `setup-node` npm cache key (`cache-dependency-path: bun.lock`) and reuse one cache key across Linux/Windows shards without double `bun-cache` misses    | ~0.5–1 min on cache-miss runs                                                        | Only 4 explicit `npm cache is not found` misses across 20 runs, and `bun-cache` already hits 100% with fallback; minor win only                               | Nothing                                                                                                             |
|   5 | Keep `NODE_COMPILE_CACHE` out of CI and CLI defaults on Windows Node 24                                                                                             | 0 min (avoids regression)                                                            | Bench above: +11 ms cold median, -0.5 to -1.6 ms warm median, 8–13× wider IQR                                                                                 | Nothing                                                                                                             |
