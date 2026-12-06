# Forge Post-Board Roadmap: Model-Proof Building Blocks & Agent-Scale Cloud

Date: 2026-12-06  
Status: Draft RFC (owner-aligned; Bitter-Lesson pruned; incremental release train). 0.0.15 shipped to npm `latest` at `230f3d2`.  
Related memory: `device/note-1323`, `device/note-1324`, `device/note-1325`  
Prior cost analysis: [docs/work/2026-11-17-cloud-cost/comparison.md](../2026-11-17-cloud-cost/comparison.md)  
Prior Owner-Layer shape & mobile prototype: forge-1662 (local reports, not tracked)

---

## 1. Core Thesis & Bitter-Lesson Boundary

**Forge is not an agent, not a model, not a chat app, and does not store your code.**  
Forge is the **deterministic coordination core and shared-state building blocks** underneath any coding agent or harness.

- **What frontier models will make obsolete (keep OUT of Forge core):**
  - Lossy dual-view text compression (`human_text` vs `agent_text` / Caveman shorthand) — token prices drop fast, prompt caching already discounts static prefixes, and stronger models reason better on clean canonical text.
  - A baked-in LLM compactor engine inside Forge — keep zero LLM inference inside Forge core; expose atomic, reversible primitives (`supersede`, `merge`, `revert`) so _any_ frontier agent or optional skill can garden the store.
  - Bespoke heuristic RAG/ranking pipelines — stick to fast, deterministic structured filters and FTS.
- **What gets _more_ valuable as models get 10× smarter (build & compound here):**
  1. **Concurrency & Authority:** atomic leases, fencing, and live cross-agent file/scope ownership (`expectedFiles`).
  2. **Contradiction-Free Bi-Temporal Truth:** explicit `proposed -> accepted -> superseded` lifecycles (`valid_from`, `valid_until`, `superseded_by`) for decisions, specs, and memory.
  3. **Verifiable Receipts & Gates:** cryptographic/structured proof of checks, reviews, and rollbacks.
  4. **Harness-Agnostic Work Graph & Push Event Bus:** issues, handoffs, and Board channels across local laptops, cloud boxes, and CI.
  5. **High-Agent-Density Local-First Sync:** designed for **30–100+ concurrent agents per power-user engineer** (`500–1,000` concurrent agents in a 10-engineer org, `50–200` ops/sec) while staying cheap at **1,000+ orgs**.
  6. **Zero-Prompt Health Signals:** deterministic SQLite rollups (`$0` LLM, `<2ms`) showing if CI, reviews/rework, issue burn, or wait bottlenecks are degrading.

Everything ships as **small, self-contained incremental releases** — never a giant batched rewrite — so each wave ships real value and makes building the next wave faster.

---

## 2. Incremental Release Train

### Release 0.0.15 (Shipped)

Close the active Board + reliability wave and cut a clean npm `latest` release before opening new epics:

- Vercel Board `0.64.0` Core (`30/30` core conformance, `#1111`–`#1121` already merged).
- `forge-2467` (`#1122`): held-open Board stores (`98 -> 1` opens) under `journal_mode=DELETE`, `synchronous=FULL`. WAL was measured (`5.8s` vs `9.1–9.5s` DELETE vs `11.7s` per-request open) but reverted because inspection stamps and restore approval assume a rollback journal; it moved to `forge-2474` in 0.0.16.
- `#1060` (`forge-2387`): namespace retirement status (Sonnet 5.5 security gate `PASS`, lands once `main` CI is green).

### Release 0.0.16 — High-Agent-Density Cloud Sync (Multi-Machine Live Sync First)

Ship right after `0.0.15` so all active developer machines (`laptop`, `instabox-forge`, `freestyle-sol`, `litel081`, and future team boxes) share live issues, leases, receipts, and memory immediately — letting us dogfood multi-machine sync while building `0.0.17`+.

- **Slice 1 (`forge-2474` -> closes `forge-2478` P1):** Switch SQLite store to `WAL` (`synchronous=FULL`) with WAL-safe inspection and restore paths. Simultaneously cuts Windows Board conformance from `9.2–13.1s` (flaking at `15s`) to `5.8s` and lays the lock-free local WAL replica foundation needed for multi-agent Cloud Sync.

Built on Cloudflare Workers Paid + SQLite Durable Objects + R2, fixing the write-amplification bottleneck in [comparison.md](../2026-11-17-cloud-cost/comparison.md) (where **98.7%** of the 1,000-org bill was SQLite DO row writes at `$1/M` above `50M` included):

1. **Split Ephemeral State from Durable Ledger Writes (~90% fewer cloud writes):**
   - **Durable SQLite ledger:** only durable transitions (issue create/claim/close, decision accept/supersede, memory write, receipt, Board message).
   - **DO RAM + alarms (volatile, `0` SQLite writes per tick):** agent presence, heartbeats, lease renewals (persist grant once on claim/transfer; keep renewals in memory), live fan-out.
   - **Lease recovery after a DO restart or eviction:** the persisted grant carries a hard `expiresAt` and fencing token. RAM renewals only refresh liveness inside that bound, and a renewal reply never promises a holder more than the persisted `expiresAt`. When a renewal needs a later bound (remaining time below half the lease), the DO persists the new `expiresAt` first (one row write), then replies. On restart, RAM state is gone and every lease falls back to its persisted `expiresAt`: holders must renew within it or lose the lease, and a reclaim bumps the fencing token so a stale holder's writes are refused. Recovery never extends a lease it cannot prove was renewed.
2. **1 Local Sync Daemon + 1 Local WAL SQLite Replica _Per Machine_ (not per agent):**
   - 50–100 agents on one laptop or box read from **one local WAL replica in `<1ms`** (`0` cloud requests, lock-free parallel WAL reads).
   - Outbound writes micro-batch over **1 persistent Hibernating WebSocket per machine** (`state.acceptWebSocket` + `ws.serializeAttachment`): **10 engineers × 100 agents = 10 cloud WebSockets**, not 1,000 (`$0` GB-s when idle).
3. **Per-Project DO Sharding + Write Packing + R2 Cold Blobs:**
   - 1 DO per project/workspace (eliminates org-wide write contention).
   - **`WITHOUT ROWID`** on text/compound-key tables and minimal secondary indexes on hot columns (`3–5×` fewer billed DO row writes).
   - `50–100ms` write micro-batching in DO memory into packed append-only event rows (`1–3` rows/batch vs `20` normalized writes/cmd).
   - Restores, snapshots, and artifacts in **R2** (zero egress; `1` R2 object write vs `1.05M` SQLite row writes on restore).

### Release 0.0.17 — Core Truth, Orientation & Deterministic Health Rollups

Make Forge's synced record contradiction-free, collision-aware, and fast to orient across every machine — with **zero LLM code inside Forge core**:

1. **Bi-Temporal Decisions & Memory:**
   - Fields `{ scope, topic, valid_from, valid_until, superseded_by, ttl_at }`.
   - Live queries return one current non-superseded truth per topic while preserving full history.
   - Atomic, reversible gardening primitives (`supersede`, `merge` with lineage, `revert <batch-id>`) plus Tier-0 deterministic cleanup (TTL expiry, stale leases/orphans).
   - Single clean canonical text (prompt-cache friendly, stable ordering; no dual-view drift). An optional standalone `forge-garden` skill lets any frontier agent curate notes on demand.
2. **1-Call `<5ms` `forge issue orient <id>` Deterministic Join:**
   - Served straight from local WAL SQLite: structured issue contract (`purpose`, `acceptanceCheck`, `dependsOn`, `blocking`, `expectedFiles`), active non-superseded decisions for that scope, relevant memory entries, and the **live cross-agent file-ownership map** across active leases.
3. **Deterministic Project Health Rollups (`forge project health` / structured JSON):**
   - Pure ledger queries (`$0` LLM) emitting compact trend series for:
     - **CI trend:** pass rate & median duration (spots CI rot early),
     - **Review / gate trend:** rework rounds & P1/P2 finding rate per PR,
     - **Issue flow:** opened vs closed net delta & stale unowned count,
     - **Bottleneck time:** time spent waiting on CI vs review vs human answers vs offline machines.
4. **Swappable `memory` Interface (`src/ports/memory.ts` + Conformance Check Kit):**
   - Mirror `src/ports/tracker.ts` so `forge/memory` (fast `<5ms`, `$0` LLM, local WAL, owner-governed) is the rock-solid built-in default, while external memory backends (Supermemory, Mem0, Zep, Honcho, `@mastra/memory`, etc.) can plug in cleanly behind the exact same contract without changing workflows or skills.
5. **Universal Typed `links[]` & Surface Pruning Audit (4-Primitive Simplicity):**
   - Collapse scattered provenance (T3 threads, PRs, commits, worktrees, plan/RFC docs, receipts, decisions) into one typed `links[]` edge table `(from_id, rel, target)` attached directly to Issues and Decisions — returned automatically by `<5ms` `forge issue orient <id>`.
   - Audit Forge's ~82 commands and ad-hoc brief/notes sprawl, retiring redundant or weak-model scaffolding so frontier models interact with a small, sharp, orthogonal core.

---

## 3. Future Horizon (Parked Until Cloud Sync Ships): Owner Layer, Mobile/Voice UX & Two-Plane External Sync

Not in the active build queue — documented here so the core primitives above stay cleanly compatible with it:

- **Balanced Two-Plane GitHub / Linear Sync (via Forge Cloud + Board Compatibility + `src/ports/tracker.ts`):**
  - Keep **GitHub / Linear** clean and human-facing (milestones, PRs, human comments, curated bot status summaries) while **Forge** holds agent-speed working memory (leases, fencing, `expectedFiles`, bi-temporal decisions, intermediate receipts) synced to local WAL replicas for `<5ms` zero-rate-limit search across 500+ agents.
  - **Borrow instead of rebuilding:** leverage Vercel Board's GitHub / Linear / Slack sync connectors and Forge's Board compatibility (`0.0.15`) + `src/ports/tracker.ts` rather than hand-building every SaaS webhook integration from scratch.
- **Layer 2 (Owner Primitives on top of Cloud + Board):** structured `ask` (question, labeled choices, default, attached artifact), who-may-answer / teammate handoff, reminder ladder (`0 / 5 / 15 / 30m`, single updating notification), snooze/sleep window, and signed-in human approval for protected actions (publish/merge/deploy).
- **Layer 1 (Thin Mobile PWA + Slack first; native shell only if CallKit/critical-alerts require it):**
  1. **Unblock:** 1-tap structured Decision Cards + signed approvals + handoff (handles ~80% of asks silently in seconds).
  2. **Batched Opt-In / Escalated Voice ("Brief & Unblock Me"):** instead of individual agents cold-calling mid-day, tap once (or escalate after the ladder expires) for a single 2-minute voice walkthrough of all pending blockers across projects, showing artifacts on screen and writing structured answers + receipts back into Forge.
  3. **Instant Project Health & Steering:** zero-prompt visual summary cards/sparklines powered directly by `0.0.17`'s deterministic health rollups (CI trend, review/rework trend, issue flow, bottlenecks, before/after feature outcomes, machine online/offline) so an owner can spot drift and steer priorities in seconds without prompting an agent.

---

## 4. Verification & Cost/Latency Budgets

| Metric                                             | Target                                           |
| -------------------------------------------------- | ------------------------------------------------ |
| Local `forge issue orient <id>` read latency       | `< 5 ms` p95 from local WAL replica              |
| Local `forge project health` rollup cost & latency | `$0` LLM, `< 5 ms` p95 SQLite query              |
| Cloud DO row writes per synced mutation batch      | `1–3` rows (down from `20` rows/cmd)             |
| Cloud DO row writes per heartbeat / lease renewal  | `0` (DO RAM + alarm only)                        |
| Cloud DO row writes per org restore                | `< 10` (bulk snapshot in R2, down from `1.05M`)  |
| Cloud WebSockets for 10 engineers × 100 agents     | `10` hibernatable sockets (1 per machine daemon) |
| Gardening / compaction safety                      | `0` LLM in core; `100%` reversible batch diffs   |
