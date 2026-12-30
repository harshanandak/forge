---
id: idea-backlog
kind: doc
title: Research and idea backlog
status: active
classification: public
links: [knowledge-workflow, decision-log, discovery-standard]
updated: 2026-12-13
---

# Research and idea backlog

One row per idea, grouped by the problem it solves. Rows are never deleted;
change the state instead. An idea here is not a commitment: work starts only
from an issue, and a commitment is recorded in the
[decision log](decisions.md).

States: `candidate` (worth doing, not scheduled), `parked` (not now, with a
reason), `revived` (an older idea that became useful again; keep the
original date and add the revival date), `adopted` (now an issue or a
decision; link it), `rejected` (with the reason, kept for history).

Columns: **Id** is `idea-<first date>-<slug>`. **Review** is the next date or
event at which someone should look again.

## Problem: hosting shared project state for teams

| Id                                      | Idea                                                                | Tags                     | State                                                                                  | Review                                                       | Source                                                                                                                     |
| --------------------------------------- | ------------------------------------------------------------------- | ------------------------ | -------------------------------------------------------------------------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `idea-2026-11-17-managed-host`          | Keep Cloudflare Workers Paid as the managed host and cut row writes | cloud, cost              | candidate (in the 2026-12-06 draft RFC, not adopted)                                   | Before the cloud support boundary moves past the owner pilot | [comparison](../../work/2026-11-17-cloud-cost/comparison.md), [pilot](pilot-cloud-hosting.md)                              |
| `idea-2026-11-17-team-owned-host`       | A team-owned machine hosts state, reached by tunnel or tailnet      | self-host, cost, network | revived 2026-12-10: Forge serve with Tailscale and Cloudflare quick tunnel connections | Before building team access on Forge serve                   | [comparison](../../work/2026-11-17-cloud-cost/comparison.md), [serve](../../serve.md), [evidence](../../serve-e2e-2571.md) |
| `idea-2026-11-17-restore-amplification` | Measure and reduce writes per restored record before scaling        | cloud, cost, restore     | candidate                                                                              | Before any cloud scale-up                                    | [comparison](../../work/2026-11-17-cloud-cost/comparison.md)                                                               |

## Adding a row

Use the next free slug under the right problem heading, or add a heading.
When a row is revived, edit it in place: set `revived <date>: <trigger>`,
keep the original id and source, and add the new source. When research
backs a row, follow the [discovery standard](../discovery-standard.md) and
link the write-up.
