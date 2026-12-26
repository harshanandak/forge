# Forge Multi-Machine Stress & Soak Report (2026-12-26)

- **Tested commit (`origin/main`)**: `888620a7702b36d12c98859907c732e7f8431b22`
- **Comparison commit (Case G)**: `4c06701c4849f9c99449ab7a8059b90f4830b2af`
- **Branch**: `test/forge-mesh-soak`
- **Environment**: Local host + remote Linux worker A over SSH `-L` port forwarding; remote light client B skipped automatically when preflight saw `3977-3979 MB` free (< `4000 MB` floor); fourth remote machine reserved and unused (load `6.76`).
- **Store isolation proof**: Single-command check confirmed isolated `records.sqlite` created under throwaway `FORGE_DEVICE_ROOT` and live store modification time unchanged (`2026-12-26T16:25:21.5092818Z` before and after).
- **Privacy**: No machine addresses, usernames, home paths, or keys appear in this report or harness.

## Case Results

| Case | Result | Seed | Key Evidence |
| --- | --- | --- | --- |
| Isolation proof | PASS | n/a | Isolated `records.sqlite` created; real store mtime unchanged to the nanosecond |
| A — Multi-machine claim race | PASS | `20261226`, `20261227` | 16/16 rounds (160 contenders across 2 machines): exact single winner, `gen=1`, 0 network errors, 0 unexpected codes |
| A2 — Concurrent creates | PASS | `20261227` | 20/20 succeeded, 20 unique IDs (round 1 `20261226` hit harness `issue_create` payload bug, fixed and re-run) |
| A3 — Hot claim-release storm | PASS | `20261228` | 10 concurrent workers on 1 issue: 20 acquired, 20 released, monotonic `gen=1..20`, 130 `LEASE_HELD`, 0 busy/internal errors |
| B1/B2 — Holder pause/expiry/takeover | PASS | `20261227` | Early claim at 5027ms got `LEASE_HELD`; expired write got `LEASE_EXPIRED`; takeover got `gen=2`; old holder write and release got `LEASE_STALE`; rev stayed 1 |
| B3 — In-process clock skew | PASS | `20261226` | 1,699 `decideLease` + 200 `memoryLeases` checks (forward, backward, NaN): 0 failures |
| B4 — Cross-principal hijack & fuzz | PASS (1 harness note) | `20261228` | Other principal with valid `leaseGeneration` refused (`LEASE_NOT_HELD`/`LEASE_HELD`); bad JSON `400`, `ttlSeconds=0` `INPUT_INVALID`, `expectRevision=-1` `INPUT_INVALID`; oversize >516 KiB resets socket (`forge-3215`) |
| C — Local offline divergence | PASS | n/a | Two disconnected local stores sharing one project ID each created `repo-1` with distinct titles intact |
| C — Shared-server stale conflict | PASS | `20261226`, `20261227` | Concurrent stale `head_write`: 1 `ok` + 1 `REVISION_CONFLICT` with `observed`; both comments preserved (`rev=2, comments=2`) |
| C2 — Serve WebSocket catch-up & revoke | PASS | n/a | Stale client caught up missed issue ID; revoked token closed with `4401`; healthy client kept receiving live updates |
| D1 — Server kill & restart mid-write | PASS | `20261226`, `20261227` | `kill -9` on remote server mid-burst, restarted on same state dir, `PRAGMA integrity_check=ok`, 12/12 exact-once |
| D1b — 8x crash-restart loop | PASS | `20261228` | 8 random `kill -9` cycles (5–60ms) across 48 writes: `integrity=ok` after every cycle, 48/48 unique exact-once |
| D2 — SSH tunnel cut mid-request | PASS | `20261226`, `20261227` | Killed `ssh -L` tunnel mid-burst (15/15 failed during cut), reopened tunnel, replayed 15/15 exact-once |
| D3 — Replay storm | PASS | `20261226`, `20261227` | 20/20 identical replies across 2 machines (1 distinct body); mutated `intent_id` returned `INPUT_CONFLICT`; 1 comment total |
| E — Node mesh contract stress | PASS | `20261227` | 200 randomized runs: 0 credential leaks, 180 `PEER_IDENTITY_MISMATCH` (`retry: never`), 20 priority fallback successes |
| E2b — Serve WS distinct-token cap & isolation | PASS | `20261228` | Cap=4 enforced across 6 distinct tokens; same-token replacement closed old socket with `4409`; oversize frame closed sender with `4400`; healthy neighbor stayed live |
| F — Disappearing machine handoff | PASS | `20261226`, `20261227` | `kill-before-send`, `kill-between-head-and-comment`, `lost-reply` all recovered exact-once over SSH `-L`; `createProcessHandoff` abort rejected |
| F2 — Torn journal recovery | PASS | `20261228` | Torn trailing line truncated cleanly; pending intent replayed exact-once |
| G — Version mismatch (`4c06701c4` vs `888620a77`) | PASS (see `forge-1482`, `forge-3214`) | n/a | Upgrade `012_state_retired` -> `013_store_generation` created 1 backup + `STORE_UPGRADED`; failed command left old store untouched; `4c06701c4` write failed opaque `BLOCK_EXECUTION_FAILED` (`forge-1482`); `4c06701c4` read exited `0`; `888620a77` write refused future migration with `STORE_NEWER` but reads exited `0` (`forge-3214`); `integrity=ok` |
| G2 — Format guard fuzz | PASS | `20261228` | All 9 bad ingress configs and 5 bad `serve_meta` versions refused cleanly |
| H — 45-minute mixed soak | FAIL (`forge-3216`) | `20261226` | 2720s (65 samples), 1227 ops, 542 ok, 66 expected `REVISION_CONFLICT`, 619 unexpected (`STORAGE_LIMIT_EXCEEDED: 617` from `elapsedSec=808`, `NETWORK_ERROR: 2`), p50 430.88ms, p95 4553.09ms, max 5433.59ms, peak RSS 71.5 MB, peak FDs 8, DB 389,120 B, WAL 0 B, 2 restarts, `integrity=ok` |

## Not Tested & Reasons

- **Hosted Cloudflare Worker / R2 / live OAuth**: Excluded by policy (no hosted service writes, no R2, no real sync accounts).
- **Concrete node-mesh network transports (`lan-mdns`, `tailscale`, `iroh-quic`, `ssh-opentunnel`, `cf-do-relay`)**: `origin/main` defines priorities and `openMesh`/`signMeshProof` protocol contracts only; no concrete production adapters exist yet.
- **3-machine contention including light remote client B**: Skipped automatically by disk guard (`3977-3979 MB` free, below `4000 MB` floor).
- **SSH reverse tunnel (`-R`)**: Remote SSH gateways rejected `-R`; distributed cases used remote server + `ssh -L` local port forwarding from the laptop instead.
- **Stage 1 device access / approval outside fixtures**: Excluded by policy.

## Issues Filed / Updated

- **P2 — `forge-3214`**: Local read commands (`memory.search`, `memory.show`, `issue.list`) return `ok: true` with no warning instead of `STORE_NEWER` on stores with unknown future migrations (`999_future_migration`). Related to `forge-1482`.
- **P2 — `forge-3216`**: `tools/e2e/handoff/serve.ts` never runs v3 maintenance/checkpointing (`serveStorageFor` lacks `setAlarm`), so projects remain at `buckets: 1` and permanently hit `STORAGE_LIMIT_EXCEEDED` at `245,760` bytes (~385 writes in soak; 19x 12 KB comments in 2/2 minimal repro).
- **P3 — `forge-3215`**: `tools/e2e/handoff/serve.ts` resets TCP socket (`ECONNRESET`) instead of returning HTTP `413` above `maxRequestBodySize`.
- **Updated — `forge-1482`** (`comment:work-1482:2`): Added Case G evidence (`4c06701c4` opaque `BLOCK_EXECUTION_FAILED` vs `origin/main` `STORE_NEWER`).

## Recommended Round on Next Machine

- Re-run Case A (multi-machine claim race) and Case D (tunnel cut & replay) with 3+ machines over direct LAN/VPN once all machines have >4 GB free.
- Re-run Case H (60-minute soak) against `src/serve/server.ts` with `maintainV3` active (and with WS sync observers attached) to measure long-run checkpoint compaction, WAL truncation, and RSS/FD stability past 10,000 ops.
- Add end-to-end transport tests once concrete `node-mesh` adapters land in `src/`.
- Test real `offline -> reconnect -> manual conflict resolution` workflow once multi-device offline sync is implemented.
