---
name: forge-review
description: "Triage PR conflicts, threads and CI on each harness wake."
---

# forge-review

If a worker brief says stop after push or PR open, link an open PR to the issue, release the claim, then stop; leave thread linking and CI watching to the orchestrator.

## Heavy proof

Heavy or critical PRs: dispatch a fresh reviewer from another model family via `forge issue call <slice> --role review`. Stop on LIMIT_REACHED. Retry REVISION_CONFLICT. Pass returned timeboxMinutes and stopBy. Have it stop and report the checkpoint when timeboxMinutes expire, never later than stopBy. Check diff, saved trunk/head output and each acceptance item. Save findings and evidence on the slice. Never claim another family.

Each push: [checkpoint](../forge-build/pull-request.md#checkpoints) `review` SHA/time, round in `next`, before replies.

## On each wake: conflicts, then threads, then CI

1. First run `forge pr state <n>` and act on `verdict`. Read checkpoint push SHA/time and round. Merge the base branch into a PR branch only to resolve a conflict or after a queue rejection. In the merge message, write `Merge-reason: conflict` or `Merge-reason: queue-rejection`. Resolve conflicts locally, commit and run `forge-build`'s Final-head proof before push. Never rebase a pushed branch or force-push.
2. Get `<owner> <repo>` from `gh repo view --json owner,name`. List unresolved threads with `node <skill-dir>/list-threads.mjs <owner> <repo> <n>`. Read comments and timestamps in full via `gh api repos/{owner}/{repo}/pulls/<n>/comments --paginate` before triage.
3. Triage only post-push comments and checks. Verify old fixes at head before closing with `Fixed in <sha>`. Other old threads wait for new evidence.

## Each finding

1. Verify in source and cite the line.
2. Fix only P0, P1 findings on lines this PR changed, inside the slice's done boundary.
3. Everything else (P2, P3, or outside the boundary) is filed. Search open issues by symptom. Comment on a match or `forge issue create --input '{"title":"...","kind":"task","labels":["review-deferred","p2"],"parent":"<epic>","body":"from <pr url> thread <id>"}'`.
4. Let the run finish, collect its failures, fix the batch, then push once. Stop after three failed runs and escalate. Commit thread and CI fixes together. Run `forge-build`'s Final-head proof before pushing.

## Reply and resolve every answered thread

Read [thread-helpers.md](thread-helpers.md) before replying or resolving.

## Red checks

Failures are real until the same test passes on rerun at the same commit. Only then call it a flake or blame load. Only known flakes qualify for a rerun. Rerun a failed CI run at most once, only to classify the failure. No in-run test or check retries, retry loops, raised timeouts or skips. Keep the check enabled.

Whoever reruns logs the job link, test name and first error line in one issue per signature (file if missing). Comment and count each repeat. Close only after a root-cause fix with a deterministic regression test or proof it cannot recur.

1. `gh pr checks <n>`, then `gh run view <run> --log-failed`.
2. Rerun only failed attempt-one jobs (`gh run rerun <run> --failed`). A second failure is real and blocks handoff.
3. Same failure signature on base (`gh run list --branch <base>`, then `gh run view <base-run> --log-failed`)? File or update and label the issue. Exclude unrelated fixes.
4. Otherwise fix in batch.

## Round budget and handoff

- Log each round (one triage pass + one push): `forge issue comment --input '{"id":"<slice>","body":"review round <k>: fixed ..., filed ...; push <sha> at <time>"}'`.
- At most 2 rounds. After round 2, split or re-plan new blockers with the orchestrator.
- No sleep loop. After each push, run `forge agent wait <n>`. For `t3-tool`, skip its steps (watch active). Otherwise do each step and follow `then`.
- When checks pass and no threads remain, hand off to `forge-land`.
