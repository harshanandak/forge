---
name: forge-loop
description: "Use when delivery resumes"
disable-model-invocation: true
---

# forge-loop

Every wake: read, route, stop. Read the chosen skill before acting.

## Steps

1. Read [session.md](session.md) on session start/restart or harness switch, before the first Forge command; [memory.md](memory.md) on session start or before a task.
2. On restart: [resume.md](resume.md). Else: `forge issue ready --input '{}'`, `forge issue stale --input '{}'`, then `forge issue show --input '{"id":"<id>"}'`.
3. 1 vague intent: `forge-intake`; 2-3 slice: `forge-cut`; 4 claim/workspace, 5 build, 6 check, 7 open PR: `forge-build`; 8 review: `forge-review`; 9-11 land: `forge-land`.
4. One agent may hold both on small work.
5. Read [doors.md](doors.md) if needed.

## Hard rules

- Workers own one claimed slice, stop at push, never merge; link an open PR to the issue, release the claim, then stop; orchestrator owns linking/CI; no PR: orchestrator claims/opens/links it.
- Doors: publish, force-push, prod-write, migration-apply, delete-branch, delete-worktree, merge-to-autodeploy, global-config. Require the owner's explicit reply naming that action; silence, "continue" or "fix all" never counts.
- Proceed on reversible actions without asking. Stop for scope beyond the done boundary or a blocked guard/hook; never route around a block.
- On LIMIT_REACHED stop and report. Workers report at timeboxMinutes expire, never later than stopBy. Never start a second worker on the same slice.
- Act only on what changed since your last push, then stop. Forge never watches: the harness wakes you.
- If Forge fails, is wrong or confusing, or lacks a capability, file `report.create` once per distinct problem, then continue.
- If Forge cannot run, append one v1 JSONL line to `<deviceRoot>/report-fallback.jsonl`. Leave out credentials, project names, paths, and file contents.
  - Create `<deviceRoot>` (`$FORGE_DEVICE_ROOT`/`~/.forge`) if absent, then append. Fields: `v`1,`id` UUID,`ts` YYYY-MM-DDTHH:MM:SS(.f)?Z/±HH:MM,`op` 1-dot lower ≤43,`code` UPPER_SNAKE ≤64,`kind` `bug`|`missing`,`message` nonblank 1-line ≤4096.

## Read on demand

- [bound-lanes.md](bound-lanes.md),[session.md](session.md),[watching.md](watching.md),[dispatch.md](dispatch.md),[memory.md](memory.md),[doors.md](doors.md),[resume.md](resume.md)
