# Forge Work-OS: Core Ontology, Classification and Redaction

Date: 2026-12-11
Status: Draft for owner review. Companion to [rfc.md](rfc.md).
Grounding: `origin/main` at `a7619ad4d`. Every `path:line` below is on that ref. External facts cite a primary source. Anything marked UNVERIFIED could not be opened at a primary source.

## 1. Why this document exists

Forge already has seven or more ways to describe "who did it", "what is it about", "who may see it" and "what proves it". Each subsystem grew its own. Adding orgs, cloud artifacts, shared context and public release notes on top of that would multiply the drift. This document fixes the vocabulary first: seven primitives, one classification label, one redaction engine, one sink rule.

## 2. Core ontology: seven primitives

Rule of thumb: a primitive is something both a person and an agent create, read, and are refused on, by the same operation. Anything else is a view, a relation or an attribute.

| #   | Primitive      | One-line meaning                                                                                | Exists today (origin/main)                                                                                                                                                                                                                               | Overlaps to merge                                                                                                                                                                  |
| --- | -------------- | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Actor**      | A person, agent or service that can act. Agents and services name a sponsoring person.          | `Actor{kind,id}` `schemas/context.json:6-15`; `Caller: agent\|human` `schemas/common.json:190-193`; Board `ActorView{person\|agent}` `src/assembly/board/actors.ts:8-23,91`                                                                              | Board actor, core Actor, lease holder label and cloud principal (`forge:{kind}:{id}`, `src/assembly/board/auth.ts:50`) become one record with an optional profile                  |
| 2   | **Work Item**  | A unit of intended work with status, owner, dependencies and labels.                            | `TrackerItem` `schemas/tracker.json:61-155`; port `src/ports/tracker.ts:20-30`                                                                                                                                                                           | Board tasks project onto Work Items (`forge-2275`..`forge-2278`); they are not a second store                                                                                      |
| 3   | **Claim**      | A fenced, expiring lease by one Actor on one Work Item.                                         | `LeaseRecord/LeaseHolder` `schemas/state.json:45-66`; `decideLease` `src/contract/lease.ts:85-162`; cloud `cloud/src/issue-lease.ts:72-77`                                                                                                               | Tracker `Attempt{holder,generation}` `schemas/tracker.json:14-60` becomes a use of Claim, not a parallel concept                                                                   |
| 4   | **Doc**        | Shared context with a kind: `doc`, `decision`, `spec`, `runbook`, `memory`.                     | Memory `Note` `src/blocks/memory/schemas/defs.json:113-194`; `decision.propose/adopt`; free-form `docs/work/*`                                                                                                                                           | Memory `level` (storage location), `scope` (relevance) and `tags` stop doubling as visibility; visibility moves to the label (section 3)                                           |
| 5   | **Artifact**   | Immutable bytes addressed by digest: report, screenshot, diff, trace, page.                     | Digest-only today: `Evidence.subject` "revision or artifact digest" `schemas/evidence.json:11`; process `outputEvidence{head,tail,digest}` `src/ports/process.ts:74-83`; backups keyed `portable/5/<sha256>` `cloud/src/project.ts:1815`                 | One descriptor shape everywhere (OCI descriptor, see [rfc.md §5](rfc.md#5-cloud-artifacts))                                                                                        |
| 6   | **Receipt**    | A verifiable statement that a check passed for an exact subject digest.                         | Local `CheckReceipt` `src/blocks/check/types.ts:142-156`; cloud `EvidenceReceipt` `cloud/src/v3-evidence.ts:36-41`; command receipts `cloud/src/issue-receipts.ts:1-3,30-34`; `ResultEnvelope` `schemas/result.json:11-27`                               | Three receipt kinds share one envelope: in-toto Statement v1 shape (`subject` digest, `predicateType`, `predicate`)                                                                |
| 7   | **Automation** | A deterministic trigger that runs an operation as an Actor and wakes an agent only on an event. | No core type (verified absent). Fragments: `agent.wait/guard`, `route.get` `src/blocks/agent/forge.block.json:15-58`; lane autopilot (default off) `src/blocks/work/schemas/config.json:138-160`; field-reports cron `field-reports/src/worker.ts:29-34` | Define it as `{trigger, op, actor, classification, wakeOn}` over existing ops. No scheduler inside Forge core (Board answers `no_scheduler`, `src/assembly/board/routes.ts:58,68`) |

**Not primitives (on purpose):**

- **Classification label**: an attribute carried by every primitive (section 3).
- **Link**: a typed edge `(from, rel, to)` between any two primitives, already planned as `links[]` in `docs/work/2026-12-06-agent-scale-cloud-and-memory/rfc.md:83`.
- **Message / channel**: a Board protocol surface (`@vercel/board`) over Work Items and Docs. Board owns the wire shape; Forge owns authority (`docs/reference/board.md:7`).
- **Org / team / project**: containers that scope Actors and grants. Identity proof comes from Clerk; grants stay in Forge (`docs/reference/cloud.md:461`, `docs/work/2026-11-09-teams-research/options-paper.md:126-130`).

## 3. One classification label

### 3.1 Levels

Four levels, monotonic, borrowed from FIRST Traffic Light Protocol 2.0 so people and models already know the words ([first.org/tlp](https://www.first.org/tlp/)).

| Forge label     | TLP 2.0    | Who may see it                                            | Typical content                                                                                                     |
| --------------- | ---------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `public`        | CLEAR      | Anyone, including public artifact links and release notes | Release notes, benchmark numbers, open-source diffs                                                                 |
| `team`          | GREEN      | Members of the org, including invited testers             | Board threads, most Work Items, receipts                                                                            |
| `internal`      | AMBER      | Members of the one project, need-to-know                  | Client project issues, private repo paths, people names                                                             |
| `secret-denied` | beyond RED | No one, no sink                                           | Credentials, tokens, keys, raw PII. Detected spans are refused or removed; never stored, synced, logged or rendered |

Why four, not TLP's RED: a live credential must not even be shared "with named individuals" through Forge, so the top tier is a hard deny, not a sharing tier. Microsoft Purview notes label effectiveness drops past about five top-level labels ([learn.microsoft.com/en-us/purview/sensitivity-labels](https://learn.microsoft.com/en-us/purview/sensitivity-labels)); four stays well under that.

### 3.2 Rules

1. **Default is `internal`.** Unlabelled records are treated as `internal` (fail closed).
2. **High-water mark.** Anything derived (a digest, a summary, a context bundle) takes the highest label of its inputs.
3. **Downgrade needs a person.** Lowering a label is an Actor action with a person approval and a one-line reason, recorded like today's memory `ApprovalChoice` (`src/blocks/memory/schemas/defs.json:372`).
4. **Project egress ceiling.** Each project config sets `egressCeiling` (`public`, `team` or `internal`). A client project sets `internal`: nothing from it can ever carry `team` or `public`, whatever an agent requests. This is the single switch that makes client data unleakable by construction.
5. **Labels gate sinks, not storage.** Storage keeps the label; every sink declares the maximum label it accepts (section 5).

### 3.3 What it replaces

| Today                                                                                           | Meaning today                                          | After                                                                                                          |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| Memory `level: device\|project` `defs.json:195-198`                                             | Where a note is stored and visible                     | Unchanged; it is storage, not visibility                                                                       |
| Memory `scope` `defs.json:34-39`                                                                | Relevance grouping, "not ACL" (`options-paper.md:161`) | Unchanged; documented as topic only                                                                            |
| Tracker `labels[]` `schemas/tracker.json:89-94`                                                 | Free tags                                              | Unchanged; plus one reserved `classification` field                                                            |
| Board KV labels, reserved `board.*` `src/assembly/board/messages.ts:57-61`                      | Message tags                                           | Board message inherits classification from its channel                                                         |
| Work security tier `securityLabels/securityPaths` `src/blocks/work/schemas/config.json:191-212` | Risk tier for merges                                   | Feeds the Receipt Gate risk tier ([rfc.md §7](rfc.md#7-landing-pr-mode-and-receipt-gate-mode)), not visibility |

## 4. One redaction and classification engine

### 4.1 Inventory of what exists (keep the good parts)

| Mechanism                                                                                        | Where                                                                                                                         | Fail mode today                                                           |
| ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Credential and secret-name scrubber, JWT check, path/email masking, NFKC and escape decoding     | `src/blocks/report/redact.ts:1-148`                                                                                           | Best effort by its own README (`src/blocks/report/README.md:18-19,31-32`) |
| Field-report wire contract: fixed sentence, `op`/`code` forced to `unknown`, HMAC install and IP | `field-reports/src/contract.ts:66-162`, `field-reports/src/ingest.ts:68-104`                                                  | Fail closed. The strongest design in the repo                             |
| Schema diagnostics `[redacted]` mode                                                             | `src/contract/schema.ts:524,555-558`; opt-in `x-redact-received` used once (`src/blocks/check/schemas/pr-state.input.json:3`) | Fail closed only when the caller asks; default echoes received values     |
| CLI positional-argument redaction                                                                | `src/surface/cli.ts:158`                                                                                                      | Fail closed                                                               |
| Process `sensitive` / `redact[]`                                                                 | `src/ports/process.ts:21-24`, `src/core/runtime/services.ts:284-305`                                                          | Exact-string replace only                                                 |
| `SecretRef {$secret:"NAME"}` only, never plaintext                                               | `schemas/common.json:205-217`, `src/core/trust/index.ts:101-105`                                                              | Fail closed                                                               |
| Cloud stores token hashes; receipts refuse `fct_` in request ids                                 | `cloud/src/tokens.ts:1-3,66`, `cloud/src/receipt-admission.ts:54-55`                                                          | Fail closed, one pattern only                                             |

Known open defects to fold in: `forge-1963` (UTF-8 vs UTF-16 fingerprint merge), `forge-1966` (over-redacted prose), `forge-2175` and `forge-2207` (schema diagnostics echo rejected secrets and URLs), `forge-2371` (unkeyed fingerprint of a redacted summary lets recipients confirm guesses).

### 4.2 Engine shape

One pure module, runtime-neutral (Bun, Node, Workers), no I/O, no LLM:

```text
classify(input, ctx) -> { label, spans[{start,end,detector,infoType,action}], denied: boolean }
  1. normalize   NFKC, percent and unicode-escape decoding, control stripping   (reuse redact.ts)
  2. detect      compiled rule table:
                   - credentials: Forge's own prefixes + gitleaks default rules (MIT, imported at build time)
                   - PII infoType names (EMAIL_ADDRESS, PERSON_NAME, ...) as the detector enum
                   - project denylist: client names, private repo slugs, people names (from project config)
                   - paths, hosts, usernames (reuse redact.ts host labels)
  3. decide      label = max(declared label, floor implied by detectors);
                 any credential detector => denied spans
  4. render      per sink: drop denied spans, mask spans above the sink ceiling, or refuse the write
```

Reuse decisions (detail in [reuse-matrix.md](reuse-matrix.md)):

- **gitleaks** rules: MIT, about 222 rules in `config/gitleaks.toml`, Go RE2 syntax that ports to JS `RegExp` ([github.com/gitleaks/gitleaks](https://github.com/gitleaks/gitleaks)). Import at build time; the project is feature complete and takes security patches only, so pin a version and own updates.
- **secretlint**: MIT, TypeScript ([github.com/secretlint/secretlint](https://github.com/secretlint/secretlint)). Use its rule presets on the Bun/local path only. Workers fit is UNVERIFIED; Workers get the compiled table.
- **detect-secrets** concepts only (Apache-2.0, last release 2024-05): baseline file, `pragma: allowlist secret`, entropy limits.
- **Presidio** (MIT, Python) and **Google DLP**: borrow infoType names and checksum validators as data. No runtime dependency.
- **TruffleHog**: AGPL-3.0. Do not embed. Optional external CI step only.

### 4.3 Four fixes that come for free once the engine exists

1. Invert the schema-diagnostics default: `[redacted]` unless a schema marks a field `x-classification: public`. Closes `forge-2175`, `forge-2207`.
2. Route process output through `classify` instead of exact-string `redact[]`.
3. Fingerprints use a keyed HMAC per install, never a bare hash of redacted text. Closes `forge-2371`.
4. Artifact dedup never crosses a project: content keys are scoped `p/<project>/sha256/<hex>` and existence checks never answer for another project, so a digest cannot be used to confirm someone else's content.

## 5. Sinks and their ceilings

Every place data leaves a trust boundary declares a ceiling. The engine runs at the sink, not only at write time, because labels and denylists change.

| Sink                           | Ceiling                                                  | Enforced how                                                                                                                                                                                              |
| ------------------------------ | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CLI stdout / JSON result       | `internal` (own project)                                 | `secret-denied` spans removed; other projects' records refused                                                                                                                                            |
| MCP tool results and resources | Caller's grant, max `internal`                           | Same as CLI; `secret-denied` artifact reads return descriptor only                                                                                                                                        |
| Cloud sync (DO)                | `internal`                                               | `secret-denied` never written; device-level memory never leaves the device                                                                                                                                |
| Cloud Artifacts read URL       | Label of the artifact, capped by project `egressCeiling` | Server-side check on the DO row; short presigned URLs only for `public` and `team`                                                                                                                        |
| Board channel                  | Channel label                                            | Message inherits channel label; posting a higher-labelled reference shows a stub                                                                                                                          |
| Field reports                  | `public` after the fixed-sentence contract               | Unchanged wire contract (`field-reports/src/contract.ts`)                                                                                                                                                 |
| Hark / chat approval cards     | `team`                                                   | Card shows label badge; `internal` items show a generic stub with no title to `team` recipients (an internal title can carry a client name), and the title only to recipients holding an `internal` grant |

## 6. Test plan (when built)

- Golden corpus: every rule in the imported gitleaks table has one positive and one negative example; the existing `test/blocks/report/redaction.test.ts` cases move into the same corpus.
- Property test: for any input and any sink, output label is never above the sink ceiling and never contains a `secret-denied` span.
- Project ceiling test: a project with `egressCeiling: internal` cannot produce a `public` artifact URL through any operation.
- Cross-project oracle test: an artifact existence check for project A never reveals objects stored by project B.

## 7. Open questions

1. Should `internal` split into `internal` and `internal+strict` (org only, no invited testers) from day one?
2. Where does the per-project denylist live so that the list itself is not synced to a less-trusted device? Proposal: device-level config, hashed terms in cloud.
3. Do we rename memory `scope` to `topic` to stop it being read as access control?
