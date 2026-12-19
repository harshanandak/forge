---
id: knowledge-workflow
kind: runbook
title: Knowledge workflow
status: active
classification: public
links: [start-here, decision-log, idea-backlog, discovery-standard]
updated: 2026-12-13
---

# Knowledge workflow

A small, manual way to keep frequent brainstorms without drowning in them,
and to find an old idea again when it becomes useful. It reuses what Forge
already has: Context Docs (this folder is indexed by
`src/blocks/work/context-docs/` and served as `forge-context://` resources),
device memory (`forge memory add` / `forge memory search`) and decisions
(`forge decision propose` / `forge decision adopt`). Nothing here runs on
its own: no new runtime, schedule or service.

This repository is public. Anything private (client names, people, machine
details, unreleased plans you cannot publish) goes to device memory instead,
and the repository file cites the memory note id.

## The five layers

| Layer        | Where                              | When                                         | Frontmatter `kind` |
| ------------ | ---------------------------------- | -------------------------------------------- | ------------------ |
| Raw capture  | `brainstorms/YYYY-MM-DD-<slug>.md` | Any brainstorm worth keeping                 | `memory`           |
| Daily digest | `digests/YYYY-MM-DD.md`            | Only on a day with new raw captures          | `memory`           |
| Weekly delta | `weekly/YYYY-Www.md`               | Only in a week with new digests or decisions | `doc`              |
| Decision log | [decisions.md](decisions.md)       | When something is actually decided           | `decision`         |
| Idea backlog | [ideas.md](ideas.md)               | When an idea is deferred, parked or revived  | `doc`              |

Folders are created by the first file that needs them; empty folders and
empty digests are never committed.

## Rules

- **Brainstorms are not commitments.** Nothing moves from a raw capture,
  digest or weekly delta into the decision log or an issue without an
  explicit owner decision recorded with its source. A digest may say
  "candidate", never "decided".
- **Never delete an idea.** Rejected and parked ideas stay in the backlog
  with their state and reason, so a later revival has history.
- **Revivals are logged.** When an older idea becomes useful again, update
  its backlog row to `revived`, add the date and the trigger, and link the
  new work. Do not create a second row.
- **Provenance on everything:** date, author or agent and model, the source
  (thread, issue, PR, memory note id, or doc path), and the commit or ref
  for repository facts.
- **Compress, do not rewrite history.** Digests and weekly deltas summarise
  and link; the raw capture stays as written.

## Templates

Raw capture:

```markdown
---
id: bs-YYYY-MM-DD-<slug>
kind: memory
title: <topic> brainstorm
status: raw
classification: public
links: [<issue ids>, <related doc ids>]
updated: YYYY-MM-DD
---

Source: <thread / issue / PR / memory note id>; by <person or agent, model>; ref <commit>.

<notes as written>
```

Daily digest (only when raw captures exist that day):

```markdown
---
id: digest-YYYY-MM-DD
kind: memory
title: Digest YYYY-MM-DD
status: active
classification: public
links: [<bs ids>]
updated: YYYY-MM-DD
---

- <one line per distinct idea> (from <bs id>). State: candidate | parked | duplicate of <idea id>.
- Open questions: <list>
```

Weekly delta:

```markdown
---
id: week-YYYY-Www
kind: doc
title: Week YYYY-Www delta
status: active
classification: public
links: [<digest ids>, <decision ids>, <idea ids>]
updated: YYYY-MM-DD
---

- Decisions (already in decisions.md): <ids>
- Next actions (each an issue id or "none"): <list>
- Deferred (each a row in ideas.md): <ids>
- Revisit triggers that fired this week: <list or none>
```

## Searching

- Read the [idea backlog](ideas.md) and [decision log](decisions.md) first;
  both are single files ordered for search by problem and tag.
- `git grep -n -i "<problem words>" docs/` covers everything else, including
  `docs/work/` research.
- Over MCP, every file here is a `forge-context://` resource;
  `forge-context://orient/{issue}` returns the docs linked to one issue.
- Device memory: `forge memory search "<topic>"`.

## Worked example

[Pilot: cloud hosting](pilot-cloud-hosting.md) traces one real planning item
from its original research to its summary and current status.
