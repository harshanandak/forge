# Forge Work-OS: Architecture and Roadmap (Releases B and C)

- Date: 2026-12-11
- Status: Draft RFC for owner review. Not adopted. No code changes.
- Tracking: Release B `forge-2723` (Cloud Artifacts `forge-2724` inside it), Release C `forge-2725`.
- Builds on: [2026-12-06 agent-scale cloud and memory RFC](../2026-12-06-agent-scale-cloud-and-memory/rfc.md) (its thesis and its "keep out" list still hold).
- Companions: [redaction-and-coherence.md](redaction-and-coherence.md) · [reuse-matrix.md](reuse-matrix.md) · [artifacts-ux-deep-dive.md](artifacts-ux-deep-dive.md) · [pruning-audit.md](pruning-audit.md)
- Grounding: `origin/main` at `a7619ad4d`/`b8a5595c`. `path:line` references are on that ref. External facts cite a primary source; UNVERIFIED marks what could not be opened.

## 1. Summary

Forge becomes a headless work operating system for people and agents by adding **one vocabulary, three surfaces and two landing modes**, almost all from existing standards:

- **One vocabulary.** Seven primitives (Actor, Work Item, Claim, Doc, Artifact, Receipt, Automation), one four-level classification label (`public`, `team`, `internal`, `secret-denied`) and one redaction engine at every sink. A project `egressCeiling` makes client data unleakable by construction.
- **Three surfaces.** Cloud Artifacts (R2, OCI descriptors, about 200 bytes of DO state per blob), Context Docs (git Markdown with MADR and Diátaxis kinds, served as MCP resources, `issue orient` from a local index), and a headless `/v1` + `@forge/sdk` that thin UIs (Board, Hark, chat) sit on.
- **Two landing modes.** Today's PR gate stays. A Receipt Gate direct-to-trunk mode is added for low-risk paths, using in-toto receipts signed by the CI producer workflow, GitHub merge queue as the single committer, and automatic revert on red. Triage is 0 tokens while green.

What we reuse instead of build: Vercel Board protocol, DO WebSocket Hibernation, R2 + OCI descriptor, in-toto + GitHub attestations + merge queue, MCP Resources/Prompts/Authorization + CIMD, gitleaks rules, TLP words, MADR, Clerk Organizations and M2M (identity only). Full table: [reuse-matrix.md](reuse-matrix.md).

What we refuse to build: a blob store, a merge queue, a signer, a scheduler inside core, a graph memory engine, an LLM anywhere in Forge core, our own chat adapters.

## 2. Boundaries (unchanged from 2026-12-06)

- Forge is a deterministic coordination core. Not an agent, model, chat app or code store (`docs/work/2026-12-06-agent-scale-cloud-and-memory/rfc.md`, §1).
- Zero LLM inference inside Forge core (same RFC, line 65).
- Forge stays the sole authority for leases, grants, approvals and merges. External boards and identity providers prove or display; they never decide (`docs/reference/board.md:7`, `docs/reference/cloud.md:461`).

## 3. Core ontology

Seven primitives, one attribute, one relation. Full mapping to today's types and the overlaps to merge: [redaction-and-coherence.md §2](redaction-and-coherence.md#2-core-ontology-seven-primitives).

```text
Actor ──claims──▶ Work Item ◀──links──▶ Doc
  │                  │                    │
  │               Receipt ──subject──▶ Artifact (by digest)
  │                  ▲
  └── runs ── Automation (trigger → op → wakeOn)

Every record carries: classification ∈ {public, team, internal, secret-denied}
Every edge is a Link (from, rel, to)
```

The merge work this implies (one Actor record, Attempt as a use of Claim, one receipt envelope) is a precondition for the label: classification should attach once, not four times.

## 4. Classification and redaction

Summary only; spec in [redaction-and-coherence.md](redaction-and-coherence.md).

- Labels mirror FIRST TLP 2.0 ([first.org/tlp](https://www.first.org/tlp/)). Default `internal`. Derived content takes the highest input label. Downgrades need a person and a reason.
- One pure `classify()` module (no I/O, no LLM, runs in Bun, Node and Workers), seeded from today's `src/blocks/report/redact.ts` plus gitleaks' MIT rule table imported at build time and a per-project denylist.
- Enforced at sinks: CLI, MCP, cloud sync, artifact URLs, Board, field reports, approval cards. Each sink declares a ceiling.
- Folds in open defects `forge-1963`, `forge-1966`, `forge-2175`, `forge-2207`, `forge-2371`.

## 5. Cloud Artifacts

### 5.1 Problem

Agents produce screenshots, reports, diffs, perf traces, replay bundles and HTML explainers. Today there is nowhere to put them: R2 is used only for v3 portable backups through a `put`/`get`-only wrapper (`cloud/src/portable-object-store.ts:3-26`, binding `cloud/wrangler.example.jsonc:44-47`). DO storage is already the tight resource (`forge-2702`: v3 ceilings widened in `c4da09915`; evidence receipts capped at 16 KiB, `cloud/src/v3-evidence.ts:59`). Blobs must never enter the DO.

### 5.2 Design

| Piece           | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Source                                                                                                                                                                   |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Descriptor      | OCI descriptor verbatim: `{mediaType, digest, size, artifactType, annotations}`; Forge fields ride in `annotations` (`org.forge.classification`, `org.forge.kind`, `org.forge.issue`)                                                                                                                                                                                                                                                                                                                                      | [OCI descriptor](https://github.com/opencontainers/image-spec/blob/main/descriptor.md)                                                                                   |
| Bucket          | New private bucket, binding `FORGE_ARTIFACTS_R2`. Never public, no `r2.dev`, no custom domain on the bucket                                                                                                                                                                                                                                                                                                                                                                                                                | [R2 public buckets](https://developers.cloudflare.com/r2/buckets/public-buckets/)                                                                                        |
| Key             | `p/<project>/sha256/<aa>/<hex>`. Dedup within a project; never answers existence for another project (prevents a confirmation oracle)                                                                                                                                                                                                                                                                                                                                                                                      | this RFC                                                                                                                                                                 |
| DO state        | One row per artifact, about 200 bytes: digest, mediaType, size, classification, kind, createdBy, createdAt, refcount, state `pending→verified→gc-pending`                                                                                                                                                                                                                                                                                                                                                                  | Workers DO limits: 8 MB row, 10 GB per object ([limits](https://developers.cloudflare.com/durable-objects/platform/limits/))                                             |
| Upload          | Client hashes → Worker `head` (dedup) → Worker-streamed `put` with `sha256` option and `onlyIf`, or presigned PUT via `aws4fetch` for large files (binding cannot presign) into a per-upload staging key, never the digest key → `head` verify size + checksum → Worker copies staging to the immutable digest key with `onlyIf` absent, deletes staging, then DO row `verified`; reusing a presigned PUT after verification can only rewrite staging, never the verified object the DO row trusts                         | [R2 Workers API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/), [presigned URLs](https://developers.cloudflare.com/r2/api/s3/presigned-urls/) |
| Receipts        | Reference artifacts by digest only; bulk links in a side namespace keyed by issue, like `evidence:<id>`                                                                                                                                                                                                                                                                                                                                                                                                                    | `cloud/src/receipt-admission.ts:175-177`                                                                                                                                 |
| Read            | Server-side label check on the DO row on every read, through a checked proxy so a label change or grant revocation takes effect on the next read. `public`: presigned GET ≤ 1 h, with that TTL stated as the revocation exposure window (R2 serves an issued URL without another Forge check until it expires). `team`: authenticated proxy reads where revocation must be immediate, or a short presign inside the stated window. `internal`: project principals only, no shareable URL. `secret-denied`: descriptor only | [redaction-and-coherence.md §5](redaction-and-coherence.md#5-sinks-and-their-ceilings)                                                                                   |
| Render          | HTML/SVG only from a separate cookieless origin with `Content-Security-Policy: sandbox`, `X-Content-Type-Options: nosniff`, `Content-Disposition: attachment` unless allowlisted                                                                                                                                                                                                                                                                                                                                           | [MDN CSP sandbox](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/sandbox)                                                   |
| MCP             | `forge-artifact://sha256/<hex>` via `resources/read` (`text` or `blob`), `resource_link` in tool results                                                                                                                                                                                                                                                                                                                                                                                                                   | [MCP resources](https://modelcontextprotocol.io/specification/2025-11-25/server/resources)                                                                               |
| Retention       | Standard tier; lifecycle to Infrequent Access after 30 days; deletion is DO-driven (refcount 0 + grace) via Queue; incomplete multipart aborts at 7 days                                                                                                                                                                                                                                                                                                                                                                   | [lifecycles](https://developers.cloudflare.com/r2/buckets/object-lifecycles/), [events](https://developers.cloudflare.com/r2/buckets/event-notifications/)               |
| Caps (proposed) | report 10 MiB, screenshot 25 MiB, diff/log 25 MiB, explainer 10 MiB, trace/bundle 100 MiB (multipart above 64 MiB)                                                                                                                                                                                                                                                                                                                                                                                                         | this RFC                                                                                                                                                                 |

Cost check: egress is free; storage $0.015-0.0185 per GB-month; one Class A op per upload; free tier covers 10 GB-month, 1M Class A and 10M Class B per month ([R2 pricing](https://developers.cloudflare.com/r2/pricing/)).

### 5.3 Failure modes

| Failure                                                 | Mitigation                                                                                              |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Client claims digest X, uploads Y; two uploaders race   | `sha256` checksum on `put`, `head` verify before the DO row, conditional write so the first writer wins |
| Blob written, DO commit lost (or the reverse on delete) | Two-phase row state; `object-create` Queue events reconcile orphans; GC only past grace                 |
| HTML artifact runs script in a Forge origin             | Sandbox origin + CSP `sandbox`; never served from the API origin; mediaType allowlist                   |

Existing issues absorbed: `forge-1949` (cloud artifact pages) and `forge-1916` (Forge canvas) become children of the Cloud Artifacts epic; pages are just the `explainer` kind rendered from the sandbox origin.

## 6. Shared context: Context Docs

### 6.1 What exists

Memory notes with `level` (device/project), `scope` (relevance label), tags, links and supersession (`src/blocks/memory/schemas/defs.json:27-198`); decisions via `decision.propose/adopt`; skills generated into `.agents/skills` and served as `skill://` MCP resources (`src/adapters/mcp-transport/index.ts:71,86,89`); dated free-form `docs/work/*`. `issue orient` is not shipped; it is planned in the 2026-12-06 RFC (lines 72, 83, 107). No MCP prompts, no AGENTS.md generation.

### 6.2 What the ecosystem settled on

`interoperable-context.org` (OpenAI, Notion, Microsoft, NVIDIA; page updated 2026-12-07) is a commitment letter, not a format: it points to MCP, AGENTS.md and Agent Skills and says memories may stay private. That removes the risk of betting wrong: Forge already speaks two of the three and needs only MCP Resources and Prompts to finish the set.

### 6.3 Design

- **One canonical text, two projections.** Context Docs are Markdown with YAML frontmatter in git (humans review, diff, blame). Local SQLite holds an index row per doc; the cloud DO holds a replica for cross-machine reads. Device-level memory stays local only.
- **Kinds:** `doc` (explanation), `decision` (MADR 4.0 headings verbatim), `spec` (reference), `runbook` (how-to), `memory` (today's notes). Diátaxis supplies the split ([diataxis.fr](https://diataxis.fr/)), MADR supplies decision shape ([adr.github.io](https://adr.github.io/adr-templates/)).
- **Frontmatter:** `id, kind, title, status, classification, level?, scope?, valid_from, valid_to, supersedes[], sources[], owner, revision`. Only `classification`, `valid_from/valid_to`, `supersedes`, `sources`, `owner` are new; the rest exist in memory or decision schemas.
- **Exposure:** `forge-context://{kind}/{id}` and `forge-context://orient/{issue}` beside `skill://`; one MCP prompt `orient`; `skills sync` writes a short pointer block into AGENTS.md (content never duplicated there).
- **`issue orient <id>` under 5 ms:** one local SQLite round trip over pre-materialized rows: the issue, its typed links, accepted decisions in scope that are valid now, top FTS memory hits, current claims. No network, no LLM. Output is one Markdown context pack, also readable as a resource.
- **Skip:** Zep, Mem0, Cognee as dependencies; borrow validity windows and episode provenance only. Keep the planned `memory` port seam so an external engine can plug in later.

## 7. Landing: PR mode and Receipt Gate mode

### 7.1 What exists

Two unsigned receipts. The local `CheckReceipt` (`src/blocks/check/types.ts:142-156`) is a content digest over commands and inputs, explicitly "not an authenticity signature" (`src/blocks/check/README.md:143-145`). The cloud `EvidenceReceipt` (`cloud/src/v3-evidence.ts:36-41`) is re-derived by the Worker from GitHub: merged PR, ancestry, runs pinned to the policy's producer workflow, all required checks green (`cloud/src/merge-evidence.ts:195-336`). Policy is server config only, now per project (`FORGE_MERGE_POLICIES`, commit `a7619ad4d`). `pr.merge` has no queue, retry or override (`src/blocks/check/README.md:18-27`).

### 7.2 Prior art that matters

- Zed's Delta: PRs disabled on its own repo; 33 people landed 570 changes to main; agents run CI before landing ([zed.dev/blog/delta-public-beta](https://zed.dev/blog/delta-public-beta)). The lesson is not "no checks", it is "checks bind to the change, not to a PR object".
- Trunk-based development at scale: one robot committer, revert or lock trunk on red ([trunkbaseddevelopment.com](https://trunkbaseddevelopment.com/committing-straight-to-the-trunk/)).
- GitHub merge queue tests the exact candidate commit; required checks must run on `merge_group`.
- jj change IDs survive rewrites ([jj glossary](https://jj-vcs.github.io/jj/latest/glossary/)); Forge's issue id already plays that role.
- Claude Code `asyncRewake` hooks: deterministic command, zero tokens while green, wake on exit 2 ([hooks docs](https://code.claude.com/docs/en/hooks)).

### 7.3 Design

|                 | PR mode (default, unchanged)         | Receipt Gate direct mode (new, opt-in per project)                                                                                                                                          |
| --------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Who lands       | `pr.merge` after `check.gate`        | GitHub merge queue as the single committer, via an automated PR the producer workflow opens for each tier-0 change (the queue accepts PRs, not direct commits, so no direct push enters it) |
| Receipt subject | merge commit of the PR               | trunk commit SHA + tree SHA                                                                                                                                                                 |
| Cloud admission | `evaluateMergeEvidence` as today     | same evaluator, `subjectKind: "trunk-commit"`, binding `{project, issueId, commitSha, baseTip}`                                                                                             |
| Signer          | none (Worker re-derives from GitHub) | producer workflow signs an in-toto Statement with `actions/attest`; Worker still re-derives                                                                                                 |
| Allowed for     | everything                           | risk tier 0 only                                                                                                                                                                            |

**Receipt envelope (both modes):** in-toto Statement v1 ([spec](https://github.com/in-toto/attestation/blob/main/spec/v1/statement.md)) wrapping today's fields: `subject` = commit and tree digests; `predicateType` = `https://forge.dev/receipt/v1` (placeholder URI); `predicate` = verdict, checks, policy digest, producer pins, actor, model, risk tier, classification, issue id, verifiedAt.

**Risk tiers** generalize today's `gate.doorPaths` and the work block's `securityLabels/securityPaths` (`src/blocks/work/schemas/config.json:191-212`):

- Tier 2 (PR + person review): auth, billing, secrets, migrations or live data, `.github/workflows/**`, cloud policy and producer config, `wrangler*`.
- Tier 1 (PR, bot review): shared contracts, schemas, dependency manifests.
- Tier 0 (direct allowed): the rest, with unfinished work behind a flag.

**Revert on red.** A post-land Automation watches the producer run for the trunk tip. On red: a revert commit through the same automated-PR queue path (never a force push), queue locked until green, revert receipt references the reverted subject. Cap automatic reverts per change; flakes go to a quarantine list, then to a person.

**0-token triage.** `workflow_run` completed → deterministic collector. Green: store receipt, wake nobody. Red: build a minimal packet (subject digest, failed check names, bounded stdio already in the receipt, diffstat, last PASS receipt id) and wake one agent with only that. This is the first concrete `Automation` record and the consumer for `forge-1896` (MCP event source).

## 8. Headless Work-OS: actors, orgs, API, thin UIs

- **Actors and orgs.** Clerk Organizations prove membership and role (`org_id` in session claims); Clerk M2M tokens give agents and services their own identity under a sponsoring person. Forge stores project grants and channel permissions natively (`src/assembly/board/access.ts:6-21` already has `read|post|react|label|sync|manage`). This changes the existing rule that "Clerk organizations are informational only and grant no project access" (`docs/reference/cloud.md:461`): Release B adds Clerk org membership as an input to Forge grants, never as the grant itself, and adopting it requires updating that reference in the same change; until then organizations remain informational only.
- **MCP auth.** Finish `cloud/src/clerk-mcp.ts` (a verified token still returns 501, `:135-136`) to the MCP 2025-11-25 authorization spec, accepting CIMD client ids. This also relieves the per-IP client registration limit (`forge-1140`).
- **`/v1` and `@forge/sdk`.** Every Forge operation already has a JSON Schema contract (`forge <noun> <verb> --help --json`). `/v1/<noun>/<verb>` is a generated HTTP projection of the same contracts, same envelope, same refusals; `@forge/sdk` is generated from the same schemas. The Board-compatible layer (`forge-2031`) stays a separate compatibility surface on top.
- **Thin UIs.** Vercel Board clients via `forge board serve` (upgrade the 0.64.0 pin to 0.75.x deliberately). Hark/sidetone for owner approvals on the phone (`forge-1662`). Vercel Chat SDK for Slack, Teams, Discord, Telegram approval cards. Local-first UI caches (Zero, LiveStore) only later and only as read caches.
- **"Linear primitives".** Superseded by [pruning-audit.md](pruning-audit.md) §3: Forge already expresses priority (p0-p4 labels plus `labelOrder`), project (the Forge project and parent epics), triage (labels plus `ready`/`blocked`/`stale` views) and roadmaps (`issue.tree`). Proposal: add zero Work Item fields; saved views become a Context Doc of filters; cycle and estimates are skipped. B5 shrinks to the deletions the audit ranks, pending owner review.

## 9. Roadmap

### 9.1 Release A (finishing; owned by other leads, not touched here)

Cloud v3 canary (`forge-2702` 4 MiB state cap, `forge-2703` request cost, `forge-2698` local→v3 migration), many projects behind one Worker (`forge-2673`), hosted MCP with Clerk (`forge-2683`), field reports (`forge-1955`). Exit: the forge project itself runs on Cloud v3 with multi-project sign-in.

### 9.2 Dependency graph

```text
                 ┌────────────── Release A exit ──────────────┐
                 ▼                                             ▼
B0 ontology + label schema ──┬──▶ B1 classify engine ──┬──▶ B2 Cloud Artifacts ──┐
                             │                         └──▶ B3 Context Docs + orient
                             └──▶ B4 Actors/Orgs/MCP auth ───────────────┐
                                  B5 pruning + saved-view docs            │
                                                                          ▼
C1 receipt envelope (in-toto) ──▶ C2 risk tiers + direct mode ──▶ C3 revert + 0-token triage
B4 ──▶ C4 /v1 + @forge/sdk ──▶ C5 thin UIs (Board 0.75, Hark, Chat SDK)
```

### 9.3 48-hour lane plan (2026-12-11 13:30 IST to 2026-12-13 13:30 IST)

Measured throughput, 2026-10-30 to 2026-12-11: 1,013 squash PRs in 43 days, median 22 per day, median PR 5 files and about 385 changed lines (git log on `origin/main`). Throughput is not the constraint. File contention with Release A and owner review are.

**Release A hot files** (open PRs #1270, #1273, #1274, #1275, #1276, #1277 on 2026-12-11): `cloud/src/project.ts`, `cloud/src/worker.ts`, `cloud/src/auth/*`, `cloud/src/mcp-*.ts`, `cloud/src/v3-*.ts`, `src/blocks/report/*`, `src/assembly/index.ts`, `src/assembly/report-*.ts`, `src/assembly/state.ts`, `src/adapters/store-sqlite/index.ts`, `src/ports/store.ts`, `docs/product.json`, `test/assembly/command-graph.integration.test.ts`. Day 1 lanes add new files only and touch none of these.

```text
Day 1 (now, new files only)              Day 2 (after Release A report PRs land)
L1 B0+B1 classify() library (forge-2727) ──▶ L5 classify() as sink filter; report redact.ts migrates (with forge-1955 lead)
L2 B3a Context Docs library (forge-2728) ──▶ L4 B3b issue orient op + forge-context:// MCP resources + orient prompt
L3 C1a in-toto receipt schema + mapper  ──▶ C1b CI emits the receipt   (L3 starts only if RFC decision 1 = A)
R1 Artifacts UX deep-dive ──▶ owner review ──▶ B2 Cloud Artifacts (also waits for Release A to clear cloud/)
R2 Pruning audit ──────────▶ owner review ──▶ L6 B5 Work Item fields, only what the audit keeps
                                              B4 Clerk org -> grant input: waits for forge-2673/2683 to land
```

| Lane | Slice                                     | Files                                                                      | Conflict check vs Release A                   | Starts                             |
| ---- | ----------------------------------------- | -------------------------------------------------------------------------- | --------------------------------------------- | ---------------------------------- |
| L1   | B0+B1 labels + `classify()` (forge-2727)  | new `src/blocks/classify/`, `schemas/classification.json`, tests           | none (report keeps `redact.ts` until L5)      | now                                |
| L2   | B3a Context Docs library (forge-2728)     | new library + `schemas/context-doc.json`, tests, `AGENTS.md` pointer       | none                                          | now                                |
| L3   | C1a receipt Statement v1 schema + mapper  | new schema + pure mapper, tests                                            | none (no `cloud/` edit)                       | on RFC adoption                    |
| L4   | B3b `issue orient` + MCP resources/prompt | `src/assembly/index.ts`, `docs/product.json`, `src/adapters/mcp-transport` | shares registration files with #1270, #1276   | after #1270 and #1276 merge        |
| L5   | `classify()` at sinks                     | output adapters, `src/blocks/report/redact.ts`                             | Field Reports lead owns `src/blocks/report/*` | after forge-1955 lead signs off    |
| L6   | B5 Work Item fields                       | per [pruning-audit.md](pruning-audit.md)                                   | tracker schema only                           | after owner reviews the audit      |
| B2   | Cloud Artifacts                           | `cloud/src/*` + new R2 binding                                             | Cloud v3 lead owns `cloud/src/v3-*`           | after UX review and Release A exit |
| B4   | Actors/orgs                               | `cloud/src/auth/*`                                                         | Clerk lead owns it                            | after forge-2673/2683 land         |

**What 48 hours can honestly deliver.** Day 1 and Day 2 lanes cover B0, B1, B3, C1 and part of B5: about 16 of the estimated 54 PRs (about 30%). The rest (B2, B4, C2-C5) is blocked on Release A owning `cloud/` or on owner review, not on worker capacity. Adding lanes would create merge conflicts, not speed. Remaining slices keep the earlier order: B2/B4 after Release A, then C2 to C5.

Slice estimates: B0 2, B1 5, B2 7, B3 6, B4 6, B5 4 (before the pruning audit), C1 3, C2 5, C3 4, C4 6, C5 6 PRs (about 54).

### 9.4 Workers

Builds on Devin SWE-2.1 primary with Muse Ember overflow; planning and review swarms on Muse Ember; one Opus lead per release; Sonnet gate only for tier-2 PRs (auth, billing, cloud policy). Resolve every dispatch through `models.mjs`; nothing here changes routing.

## 10. Risks

| Risk                                                            | Mitigation                                                                                                      |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Label plumbing touches every schema and collides with Release A | B0 is additive (optional field, default `internal`), lands schema-only first; behaviour changes wait for A exit |
| Direct mode lands a semantically broken pair of clean merges    | Merge queue tests the exact candidate; tier 0 only; revert on red                                               |
| Redaction false negatives leak client data through public links | `egressCeiling: internal` on client projects blocks every `public` sink; person approval is the second key      |
| Scope creep into a full PM tool                                 | Seven primitives; every new field must map to one; Plane/Huly-style features rejected by default                |
| Vendor drift (Clerk, Board, Hark are young or proprietary)      | Each sits behind a port; Forge keeps grants, leases and receipts                                                |

## 11. Out of scope

Any change in `src/` or `cloud/` from this RFC; npm publish; Worker deploys; Release A lanes; graph memory engines; an in-core scheduler; our own chat adapters or mobile app.

## 12. Evidence ledger

| Claim class                                | Rung                                                                                                                                                                                  |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `origin/main` file:line facts              | 2 (pointed at line). Spot-checked by the lead: `cloud/src/portable-object-store.ts`, `cloud/src/v3-evidence.ts:59`, `src/blocks/report/redact.ts:1-10`, `docs/reference/cloud.md:461` |
| Velocity numbers                           | 4 (computed from `git log` by a research worker; not re-run by the lead)                                                                                                              |
| External platform limits, prices, licenses | 1-2 (primary-source pages read by research workers on 2026-12-11; not re-fetched by the lead)                                                                                         |
| Effort savings in the reuse matrix         | 1 (estimates)                                                                                                                                                                         |
| Issue states (`forge-*`)                   | 4 for the eleven ids the lead listed with `forge-next issue show` on 2026-12-11; others 1                                                                                             |
