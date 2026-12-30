# Forge

Forge (`@southbrick/forge`, command `forge`) builds CLI and MCP tools from block operations. Core knows no workflow; stages, TDD and pull requests belong in blocks/templates. Consumers need npm and Node 24.15+ in 24.x or Node 26+ (not 25).

Commands: `package.json`. Guards: `test/structure`.
Agents: use `forge <noun> <verb> --help --json` or `forge catalog describe <noun.verb>` for the full JSON contract.

## Gotchas

- `no-comments` refuses new source/test comments; put reasons in a named test, constant or issue.
- `bun lint` and `bun fmt` run at the canary in `tools/bun-lint-version.json` (hint: `bunx bun@<package> fmt`). `bun check` needs Bun 1.4.3+.
- `pr-preflight` runs typecheck, lint, format check, a build and source scans. Prove red then green in CI. Use `--affected` only after CI queues for over 10 minutes (owner, 2026-12-29). No local git hooks; never bypass failing checks.
- Work in a git worktree under `.worktrees/`, based on fetched `origin/main`.
- RFCs, plans, ideation, E2E logs: private `harshanandak/forge-kb`, not `docs/work/`.
- Commit with conventional titles (`feat:`, `fix:`, `docs:`, `chore:`, `refactor:`, `test:`, `ci:`). The checked PR title becomes the squash-merge title and the changelog line.
- After cloning, run `forge skills sync`. People run `/forge-loop`; models read `.agents/skills/forge-loop/SKILL.md`.
- Checks: PASS 0, FAIL 1, INCOMPLETE/NOT_EXECUTED 2; non-PASS keeps its receipt (`ok:false`).

## Workflows

Runbook: [docs/workflows/README.md](docs/workflows/README.md).

| Need                          | Run                                              |
| ----------------------------- | ------------------------------------------------ |
| Record help after build       | `bun tools/workflows/help-fingerprints.ts`       |
| Gate before `git push`        | `bun tools/workflows/pr-preflight.ts`            |
| Open PR gate and review state | `bun tools/workflows/ci-drain.ts`                |
| Cancel superseded CI runs     | `bun tools/workflows/ci-drain.ts --cancel-stale` |
| Group failures in CI logs     | `bun tools/workflows/ci-failures.ts <logs>`      |

Script recurring friction or >2x speedups in `tools/workflows/` and list here in the same PR.

## Standards

Read [CODING_STANDARDS.md](CODING_STANDARDS.md) before writing or reviewing code, adding a dependency or test, or retiring something. Most rules are guarded in `test/structure`.
Review guidelines: check every diff against [docs/review-guidelines.md](docs/review-guidelines.md).
Start here: [docs/context/start-here.md](docs/context/start-here.md). Context Docs live in `docs/context/` (schema `schemas/context-doc.json`).
Index and orient packet library: `src/blocks/work/context-docs/`.
