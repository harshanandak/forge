---
id: decision-log
kind: decision
title: Decision log
status: active
classification: public
links: [knowledge-workflow, idea-backlog]
updated: 2026-12-13
---

# Decision log

The canonical index of owner decisions that change what Forge builds or
how. Newest first. A row needs a dated source in which the owner made the
decision: an issue, a PR, a doc's recorded owner decision, or a
`forge decision adopt` record. Recommendations, digests and brainstorms do
not qualify.

`forge decision propose` and `forge decision adopt` store project
decisions but have no supersede operation, so supersession is recorded
here: the new row names what it supersedes, and the old row gets
`superseded by <id>`. Never edit a decision's text after the fact; add a
new row.

| Id                                       | Date       | Decision                                                                                                                                                                                                                                            | Supersedes                                                                                                                                        | Superseded by | Source                                                                      |
| ---------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- | --------------------------------------------------------------------------- |
| `dec-2026-12-13-roadmap-coherence-first` | 2026-12-13 | Coherence first, then a cloud security baseline, then one narrow collaboration slice; owner-used cloud workflows stay supported; generic app, automation, tracker and optional integration work stops starting; capabilities follow the reuse order | none                                                                                                                                              | none recorded | [roadmap](../roadmap.md)                                                    |
| `dec-2026-11-25-cloud-v3-contract`       | 2026-11-25 | The cloud v3 production contract for the fresh-project pilot ships, in the parts its status note marks as governing                                                                                                                                 | none                                                                                                                                              | none recorded | [contract](../../work/2026-11-23-cloud-v3-contract/contract.md) status line |
| `dec-2026-11-11-teams-open-source`       | 2026-11-11 | Team features are open source under MIT like the core; no license or entitlement check exists; only the hosted service is paid (forge-1198)                                                                                                         | Closed-layer, enterprise-license and entitlement parts of the [teams phase 1 plan](../../work/2026-11-10-teams-phase1/plan.md); closes forge-1077 | none recorded | [plan](../../work/2026-11-10-teams-phase1/plan.md), first line              |
