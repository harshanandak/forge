---
id: discovery-standard
kind: runbook
title: Discovery standard
status: active
classification: public
links: [start-here, knowledge-workflow, idea-backlog, roadmap]
updated: 2026-12-13
---

# Discovery standard

Use this before committing meaningful build effort (more than one slice) to
a new capability. It extends the packaged
[prior-art step](../../templates/delivery/skills/forge-intake/prior-art.md)
(Copy, Their mistakes, Decision) with the search discipline that step
assumes. The failure it prevents: "no competitors" stated with confidence,
followed by a fast-growing close match found later.

## Steps

1. **Name the user job** in one sentence, without product words. Example:
   "an owner approves an agent's risky action from a phone".
2. **List search terms:** the job's synonyms, the problem as users describe
   it, and at least two adjacent categories (tools that solve a neighbouring
   job and could grow into this one).
3. **Search at least three source types**, for example: GitHub (search,
   topics, release history), package or app marketplaces (npm, VS Code
   Marketplace, app stores, MCP registries), official vendor docs and
   changelogs, and launch or discussion sites. Note any source you could
   not open.
4. **Sort each find** into one bucket:
   - **Direct match:** does the same job for the same user.
   - **Partial substitute:** covers part of the job, or the job by a
     workaround users already accept.
   - **Emerging alternative:** early, fast-moving, or announced; may become
     a direct match.
   - **Unverified claim:** a name or feature you saw mentioned but could
     not confirm at a primary source.
5. **Record evidence** for each find: link, date read, and the exact feature
   evidence (the doc section, release note or README line), not a summary.

## Required write-up

Post it on the intent issue, or as a Research doc under `docs/work/`:

- **Job** and **search terms** (step 1 and 2).
- **Search boundary:** sources searched, queries used, date, and what was
  out of reach (paywalled, private, not indexed, other languages).
- **Finds** by bucket, each with dated link and feature evidence.
- **Gaps:** what you could not check.
- **Revisit trigger:** a default, not a scheduled task. Re-run before the
  next major build on this capability, or after about 4 weeks when the
  market is fast-moving (agent tooling usually is), whichever comes first.
  Put the trigger in the [idea backlog](knowledge/ideas.md) entry.

## Build-or-buy evidence template

For a build-or-buy decision, add this to the write-up:

```markdown
Scenario: <one real use from an issue or a user, not a hypothetical>
Must-haves: <3 to 5 checks the tool has to pass for that scenario>
GitHub-native search: <query on GitHub code, topics or Marketplace, date, top finds>
Closest substitute tested: <name, version, what you ran, date>
What failed: <each must-have it missed, with the output or doc line>
Fit, maintenance burden, license: <for each option tested>
Verdict: use as-is | configure | integrate | adopt library | adapt code | build the missing part | undecided, and why (see the reuse order in the roadmap)
```

Testing the closest substitute means running it against the scenario, not
reading its README.

## Escalation

Start with the smallest durable step and escalate only when real misses
keep happening. The steps:

1. **This checklist and the template above** (current step). Trial it on
   the next few real build-or-buy decisions.
2. **Existing tools or an optional thin block**, only if agents keep
   skipping mechanical steps even with this checklist (for example a
   `forge check` that confirms the template fields are filled in).
3. **One enforceable evidence check at the expensive commitment point**,
   only if costly wrong build decisions still get through after step 2.
   Put it where a build is approved, not on every issue.

No integration, scheduler or new runtime belongs to any step. Existing
hard checks stay as they are; escalation never removes or weakens them.

Escalation log (one row per miss; escalate when the trigger fires):

| Date | Decision | Miss and cost | Step in use | Escalation trigger met? |
| ---- | -------- | ------------- | ----------- | ----------------------- |

Default trigger: the same kind of miss on two decisions while a step is in
use moves to the next step; one costly wrong build (a week or more of
work thrown away) moves to step 3.

## Rules for conclusions

- "No match found" means "none found within this boundary on this date".
  Never write "no tool exists" or "no competitors".
- Stars, downloads and release counts are activity signals, not adoption.
  Say "~250 stars, release on <date>", never "widely used".
- An unverified claim never decides anything. Mark it UNVERIFIED and say
  what would confirm it.

## Example of a scoped negative conclusion

From the 2026-12-11 [reuse matrix](../work/2026-12-11-forge-work-os-rfc/reuse-matrix.md):
the repository lists Hark (now `R44VC0RP/sidetone`) as an owner approval
surface, with this note: "The name 'Review Deck' was not found in its
README (UNVERIFIED); treat that feature name as unconfirmed." That is the
right shape. It names the source (the README), the date (read 2026-12-11),
and the limit (README only, not the app or its changelog). It does not
claim the feature does not exist. Written to this standard it would also
add a revisit trigger, for example "check the app's release notes before
building the phone approval surface".
