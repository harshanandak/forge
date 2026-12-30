---
id: pilot-cloud-hosting
kind: doc
title: "Pilot: cloud hosting research, original to status"
status: active
classification: public
links: [knowledge-workflow, idea-backlog, decision-log]
updated: 2026-12-13
---

# Pilot: cloud hosting research

One real planning item from this repository, run through the
[knowledge workflow](README.md). Facts are from `origin/main` at
`0547ecee5`; no outside sources were added.

## 1. Original

[docs/work/2026-11-17-cloud-cost/comparison.md](../../work/2026-11-17-cloud-cost/comparison.md),
research dated 2026-11-17, evidence level "vendor documentation and
repository inspection". It priced three ways to host Forge for teams:

- **Workers Paid + Durable Objects:** $5 / $10 / $506.50 a month for 10 /
  100 / 1,000 teams; restore writes dominate at scale.
- **OpenTunnel self-hosted relay:** $7.09 to $14.18 a month of illustrative
  infrastructure, with capacity, availability and operations unproven.
- **Tailscale Standard, one private tailnet per team:** $240 to $24,000 a
  month, because seats scale with people.

Its recommendation: "retain Workers Paid and reduce writes ... revisit
restore amplification before scaling".

## 2. Summary (what a digest would keep)

- Candidate: keep Cloudflare Workers Paid as the managed host; cut row
  writes, which are the bill.
- Parked: a team-owned host reached through a tunnel or a tailnet. Cheap or
  private, but availability depends on a member's machine.
- Open question: restore amplification (about 131 writes per record in the
  stated fixture) before any scale-up.

## 3. Status and revisit (as of 2026-12-13)

| Thread                             | Status                            | Evidence in the repository                                                                                                                                                                                                                                                                                                  |
| ---------------------------------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workers Paid, reduce writes        | Carried into a draft, not adopted | The 2026-12-06 draft RFC builds on Workers Paid and targets the write bottleneck, citing this comparison ([rfc.md](../../work/2026-12-06-agent-scale-cloud-and-memory/rfc.md), line 48)                                                                                                                                     |
| Cloud support                      | Pilot only                        | `docs/product.json` feature `forge.self-hosting`: "Pilot Worker deployment ... The supported release covers local project storage only."                                                                                                                                                                                    |
| Team-owned host (tunnel / tailnet) | **Revived** in a different form   | [Forge serve](../../serve.md) is "the self-hosted counterpart of the Cloudflare Worker" and connects over Tailscale or a Cloudflare quick tunnel; live two-machine evidence on 2026-12-10 in [serve-e2e-2571.md](../../serve-e2e-2571.md). Neither file links back to the comparison, which is the gap this workflow closes |
| Restore amplification              | Open                              | No later doc in the repository reports a measured fix                                                                                                                                                                                                                                                                       |

Revisit triggers (defaults, not scheduled):

- Before the cloud support boundary moves past the owner pilot, re-run the
  cost model with measured writes, not the assumed 20 per command.
- Before building team access on Forge serve, compare its availability
  against the managed option using this table as the baseline.

The resulting rows are `idea-2026-11-17-managed-host`,
`idea-2026-11-17-team-owned-host` and
`idea-2026-11-17-restore-amplification` in the [idea backlog](ideas.md).
There is deliberately no [decision log](decisions.md) row: the comparison
recommended a host, but no owner decision in the repository adopted it.
Logging one would turn research into a commitment.
