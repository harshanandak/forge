---
id: doc-manifest
kind: spec
title: Doc manifest
status: active
classification: public
links: [start-here, knowledge-workflow]
updated: 2026-12-13
---

# Doc manifest

Every tracked Markdown doc (88 files on `origin/main` at `0547ecee5`, plus
the files this change adds and `docs/product.json`) has exactly one class.
Read [Start here](start-here.md) first; this page answers "what is this file
and can I trust it?".

| Class      | Meaning                                                     | Trust                                              |
| ---------- | ----------------------------------------------------------- | -------------------------------------------------- |
| Required   | Entry points every reader needs                             | Current; keep short                                |
| Reference  | Describes shipped behaviour or a live contract              | Authoritative; fix it when behaviour changes       |
| Generated  | Rendered from a source file                                 | Edit the source, never the output                  |
| Packaged   | Ships in the npm package or is installed into user projects | Authoritative product content                      |
| Process    | How contributors and agents work in this repository         | Current rules                                      |
| Research   | Dated investigation with sources                            | True as of its date; re-check before relying on it |
| Proposal   | Dated plan or RFC not (fully) adopted                       | Not a commitment; check its status line            |
| Historical | Completed evidence or a superseded plan                     | Kept for provenance; do not build from it          |
| Knowledge  | The capture, digest and decision system                     | See [knowledge workflow](knowledge/README.md)      |
| Fixture    | Test input that happens to be Markdown                      | Not documentation                                  |

Logical archive: Historical docs stay at their paths. Issues, pull requests,
memory notes and other docs link to these paths, so a move would break
links or need redirect stubs. This page is the archive index instead.

## Required

| Path                           | Note                                                      |
| ------------------------------ | --------------------------------------------------------- |
| `README.md`                    | Install, quickstart, feature summary                      |
| `AGENTS.md`                    | Agent rules; byte budget in `test/structure/budget.json`  |
| `docs/context/start-here.md`   | Task routing (this change)                                |
| `docs/context/doc-manifest.md` | This page                                                 |
| `docs/context/roadmap.md`      | Continue, stop starting, next, later, and the reuse order |

## Reference

| Path                                            | Note                                                                                                                            |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `docs/product.json`                             | Feature inventory with statuses; the source of `docs/product.md`                                                                |
| `docs/reference/board.md`                       | Board protocol surface and conformance                                                                                          |
| `docs/reference/ci-tiers.md`                    | CI tiers; read by `tools/ci/change-scope-cases.ts` tests                                                                        |
| `docs/reference/cloud.md`                       | Cloud pilot contract; linked from workflows and scripts                                                                         |
| `docs/reference/project-manifest.md`            | `.forge/config.yaml` fields                                                                                                     |
| `docs/reference/service-providers.md`           | Interfaces assembly supplies to blocks                                                                                          |
| `docs/reference/store-export.md`                | Local store export format                                                                                                       |
| `docs/reference/windows-process-supervision.md` | Linked from `src/adapters/process/run.ts`                                                                                       |
| `docs/serve.md`                                 | Forge serve self-host                                                                                                           |
| `docs/dependencies.md`                          | Dependency ledger; parsed by `test/structure/lib/ledger.ts`                                                                     |
| `docs/release.md`                               | Release and npm trusted publishing                                                                                              |
| `docs/context/README.md`                        | Context Docs format and library                                                                                                 |
| `docs/adr/001-hub-effect-worker-ownership.md`   | Accepted decision still in force; edge case: an ADR is a decision record, but this one governs running code, so it is Reference |
| `field-reports/README.md`                       | Field report wire contract                                                                                                      |
| `field-reports/RUNBOOK.md`                      | Field reports service runbook                                                                                                   |
| `sandbox/README.md`                             | Sandbox seal usage                                                                                                              |
| `migrations/README.md`                          | State schema baseline                                                                                                           |
| `src/adapters/process/README.md`                | Process adapter                                                                                                                 |
| `src/core/runtime/README.md`                    | Runtime core                                                                                                                    |
| `src/core/state/README.md`                      | State core                                                                                                                      |
| `src/blocks/accounts/README.md`                 | Block                                                                                                                           |
| `src/blocks/board/README.md`                    | Block                                                                                                                           |
| `src/blocks/check/README.md`                    | Block                                                                                                                           |
| `src/blocks/cloud/README.md`                    | Block                                                                                                                           |
| `src/blocks/project/README.md`                  | Block                                                                                                                           |
| `src/blocks/report/README.md`                   | Block                                                                                                                           |
| `src/blocks/serve/README.md`                    | Block                                                                                                                           |
| `src/blocks/work/README.md`                     | Block                                                                                                                           |

## Generated

| Path              | Source                                                                                                                                                         |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docs/product.md` | `docs/product.json` via `bun tools/product/render.ts`; the JSON is the feature inventory and is checked by `test/structure/product-claims.integration.test.ts` |

## Packaged

Edge case: these are product content, not repository docs. They ship in the
npm package (`package.json` `files`) and are copied into user projects, so
they must not link to repository-only paths.

| Path                                                       | Note                                                                                            |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `docs/writing-a-block.md`                                  | Listed in `package.json` `files`                                                                |
| `templates/delivery/verify-guide.md`                       | Delivery template                                                                               |
| `templates/delivery/harness/ask-first.md`                  | Harness rule                                                                                    |
| `templates/delivery/harness/command-guard.md`              | Harness rule                                                                                    |
| `templates/delivery/harness/done-claim.md`                 | Harness rule                                                                                    |
| `templates/delivery/harness/memory-rules.md`               | Harness rule                                                                                    |
| `templates/delivery/harness/output-guard.md`               | Harness rule                                                                                    |
| `templates/delivery/skills/forge-build/SKILL.md`           | Skill                                                                                           |
| `templates/delivery/skills/forge-build/accounts.md`        | Skill reference                                                                                 |
| `templates/delivery/skills/forge-build/pull-request.md`    | Skill reference                                                                                 |
| `templates/delivery/skills/forge-cut/SKILL.md`             | Skill                                                                                           |
| `templates/delivery/skills/forge-cut/framing.md`           | Skill reference                                                                                 |
| `templates/delivery/skills/forge-intake/SKILL.md`          | Skill                                                                                           |
| `templates/delivery/skills/forge-intake/prior-art.md`      | Skill reference; the [discovery standard](discovery-standard.md) extends it for this repository |
| `templates/delivery/skills/forge-intake/prototype.md`      | Skill reference                                                                                 |
| `templates/delivery/skills/forge-intake/rounds.md`         | Skill reference                                                                                 |
| `templates/delivery/skills/forge-land/SKILL.md`            | Skill                                                                                           |
| `templates/delivery/skills/forge-land/owner-approval.md`   | Skill reference                                                                                 |
| `templates/delivery/skills/forge-loop/SKILL.md`            | Skill; the operating entry point                                                                |
| `templates/delivery/skills/forge-loop/bound-lanes.md`      | Skill reference                                                                                 |
| `templates/delivery/skills/forge-loop/dispatch.md`         | Skill reference                                                                                 |
| `templates/delivery/skills/forge-loop/doors.md`            | Skill reference                                                                                 |
| `templates/delivery/skills/forge-loop/memory.md`           | Skill reference                                                                                 |
| `templates/delivery/skills/forge-loop/resume.md`           | Skill reference                                                                                 |
| `templates/delivery/skills/forge-loop/session.md`          | Skill reference                                                                                 |
| `templates/delivery/skills/forge-loop/watching.md`         | Skill reference                                                                                 |
| `templates/delivery/skills/forge-review/SKILL.md`          | Skill                                                                                           |
| `templates/delivery/skills/forge-review/thread-helpers.md` | Skill reference                                                                                 |

## Process

| Path                               | Note                                                                                                       |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `CONTRIBUTING.md`                  | Checks and pull requests                                                                                   |
| `CODING_STANDARDS.md`              | Code rules; byte budget in `test/structure/budget.json`                                                    |
| `docs/review-guidelines.md`        | Recurring review findings                                                                                  |
| `SECURITY.md`                      | Vulnerability reporting                                                                                    |
| `CODE_OF_CONDUCT.md`               | Community rules                                                                                            |
| `.github/pull_request_template.md` | Pull request body                                                                                          |
| `tools/lane-brief.md`              | Edge case: a prompt template filled by `tools/lane-run.ts`, not prose for people; edit only with that tool |
| `tools/lane-fix.md`                | Prompt template, as above                                                                                  |
| `tools/lane-review.md`             | Prompt template, as above                                                                                  |
| `tools/lane-test.md`               | Prompt template, as above                                                                                  |

## Research

| Path                                                                | Date       | Note                                                                                              |
| ------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------- |
| `docs/work/2026-11-09-teams-research/options-paper.md`              | 2026-11-09 | Team options with default choices; cited by the Work-OS redaction draft                           |
| `docs/work/2026-11-17-cloud-cost/comparison.md`                     | 2026-11-17 | Hosting cost comparison; pilot item in the [knowledge workflow](knowledge/pilot-cloud-hosting.md) |
| `docs/work/2026-12-11-forge-work-os-rfc/reuse-matrix.md`            | 2026-12-11 | Reuse verdicts with dated sources                                                                 |
| `docs/work/2026-12-11-forge-work-os-rfc/pruning-audit.md`           | 2026-12-11 | What to simplify before adding fields                                                             |
| `docs/work/2026-12-11-forge-work-os-rfc/artifacts-ux-deep-dive.md`  | 2026-12-11 | Cloud Artifacts UX research                                                                       |
| `docs/work/2026-12-11-forge-work-os-rfc/redaction-and-coherence.md` | 2026-12-11 | Ontology and redaction draft                                                                      |

## Proposal

| Path                                                       | Status line in the file                                                                                              |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `docs/work/2026-12-06-agent-scale-cloud-and-memory/rfc.md` | Draft RFC                                                                                                            |
| `docs/work/2026-12-11-forge-work-os-rfc/rfc.md`            | Draft RFC for owner review; not adopted                                                                              |
| `docs/work/2026-11-18-tracker-switch/runbook.md`           | Edge case: a runbook, but execution is blocked (P12 to P14) and it authorizes no move, so it is a proposal until run |

## Historical

| Path                                                 | Why historical                                                                                                                          |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `docs/work/2026-11-10-teams-phase1/plan.md`          | Partly superseded by the 2026-11-11 owner decision recorded at its top; teams wait for the cloud journey                                |
| `docs/work/2026-11-10-teams-phase1/tasks.md`         | Same supersession; rewritten task list not started                                                                                      |
| `docs/work/2026-11-23-cloud-v3-contract/contract.md` | Edge case: design record shipped by owner decision on 2026-11-25; the live contract is `docs/reference/cloud.md`, so this is provenance |
| `docs/serve-e2e-2571.md`                             | Live acceptance evidence for forge serve at `e1514dc1`; keep as reference evidence, never delete                                        |
| `docs/local-read-performance.md`                     | Measured performance evidence for one baseline; re-measure rather than reuse its numbers                                                |

## Knowledge

| Path                                            | Note                                     |
| ----------------------------------------------- | ---------------------------------------- |
| `docs/context/discovery-standard.md`            | Prior-art and competitor search standard |
| `docs/context/knowledge/README.md`              | Capture, digest, weekly delta workflow   |
| `docs/context/knowledge/decisions.md`           | Canonical decision log                   |
| `docs/context/knowledge/ideas.md`               | Research and idea backlog                |
| `docs/context/knowledge/pilot-cloud-hosting.md` | Worked example                           |

## Fixture

| Path                                                                                       |
| ------------------------------------------------------------------------------------------ |
| `test/project/fixtures/bare/repo/README.md`                                                |
| `test/project/fixtures/go-module/repo/docs/decisions.md`                                   |
| `test/project/fixtures/npm-vitest/repo/.github/ISSUE_TEMPLATE/bug.md`                      |
| `test/project/fixtures/yarn-hooks-adr/repo/docs/adr/0001-record-architecture-decisions.md` |
| `test/project/fixtures/yarn-hooks-adr/repo/docs/adr/0002-use-postgres.md`                  |
| `test/project/fixtures/yarn-hooks-adr/repo/docs/adr/0007-drop-redis.md`                    |

## Keeping this current

A new doc gets a row in the same change. A doc whose status line changes
moves class here in the same change. When a Proposal is adopted, its live
parts belong in Reference or `docs/product.json`, and the proposal becomes
Historical.
