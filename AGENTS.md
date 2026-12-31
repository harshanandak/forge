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

| Need            | Run                                              |
| --------------- | ------------------------------------------------ |
| Record help     | `bun tools/workflows/help-fingerprints.ts`       |
| Promote dev     | `bun tools/workflows/promote.ts check <sha>`     |
| Pre-push gate   | `bun tools/workflows/pr-preflight.ts`            |
| PR checks       | `bun tools/workflows/ci-drain.ts`                |
| Review ready    | `bun tools/workflows/review-ready.ts`            |
| List findings   | `bun tools/workflows/review-findings.ts`         |
| Cancel stale CI | `bun tools/workflows/ci-drain.ts --cancel-stale` |
| Group failures  | `bun tools/workflows/ci-failures.ts <logs>`      |

Script repeat work or >2x speedups in `tools/workflows/`. List in the same PR.

## Standards

Read [CODING_STANDARDS.md](CODING_STANDARDS.md) before code, review, dependencies, tests or retirement. Guards in `test/structure`.
Check every diff against [review guidelines](docs/review-guidelines.md).
Context Docs live in `docs/context/` (frontmatter schema `schemas/context-doc.json`).
Index and orient packet library: `src/blocks/work/context-docs/`.
