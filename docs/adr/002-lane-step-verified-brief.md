# ADR-002 Verified brief consumption for lane steps

## Context

An inspect result names a lane, checkout, revision and brief digest. The
workflow's lead-approved input supplies the trust decision. The context carries
neither a signature nor a reservation.

## Decision

Consumption resolves the brief from the unique lane registry entry. It reads
the file once through the bounded reader, checks SHA-256 over the original
bytes and uses those bytes for all later processing. The consumer rechecks the
workspace, branch, head, cleanliness, lease and local stop state. Cloud-bound
contexts are refused.

The step contract admits a closed set of operations. The initial operation
verifies the brief and reports its status. Forge remains the state authority.
Evidence writes and dispatch require their own steps. Merge, pushes to main
and lane close stay outside the workflow.

Verified consumption samples Git before `lane.evidence`, outside the write.
The owner fences the lease and issue, stop and evidence revisions together,
leaving uncertain reservations pending for reconciliation.

Linked worktrees use the shared checkout's cloud authority. Routing and local
writes verify Git metadata, the selected store, and any local binding or
manifest against that owner. Cloud login runs from the owning checkout.

`ci-observe` pins the lease generation and same-repository PR. It reserves one
call, observes native PR status once, settles and matches the complete record
on readback before returning the observation. Git and GitHub are sampled again
at the effect and handback boundaries. Those samples cannot join the owner's
transaction. Uncertain writes require reconciliation. Native cloud or local
authority refusals retain their codes with lane-step exit 2.

`gate` uses the same lifecycle and spends one review round. It runs
`check.gate` for the pinned PR using the configured receipts, checks, reviews,
threads and door rules. Gate's GitHub calls use the pinned repository even
when the check configuration omits `GH_REPO`. A matching PASS returns
merge-ready only after settlement, complete readback and fresh authority
samples. Complete refusals settle as FAIL or INCOMPLETE. An unknown result
leaves the reservation pending.
The lead rechecks the exact head before its separate merge.

`reserve-fix` takes the same verified context as the other evidence steps:

```json
{
  "kind": "reserve-fix",
  "pr": "https://github.com/example/project/pull/7",
  "generation": 3
}
```

Set this object as `step` in the consume request. This step prepares a fix
intent for the pinned PR and head. The owner charges one action and one CI fix
round at reserve, preserves the review count, and settles with `reserved`.
After complete readback and fresh authority samples, the consumer returns
`fix-reserved` with the PR URL, head, reservation number and evidence
revision. These fields describe the accepted intent. Dispatch has its own
admission and must verify current authority and the pinned head. CI failure
is outside the meaning of this result.

A pending reservation requires reconciliation even across processes or lease
generations. After a known settlement, another explicit request reserves and
charges a new round if budgets permit. Changes to the PR, local checkout or
lease discovered after settlement withhold the handback and preserve the
accepted record.

Run `bun run build` before using these actions from a source checkout. They
load the built native assembly and its packaged block entries.
