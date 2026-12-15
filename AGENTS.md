# Forge

Forge (`forge-workflow`, command `forge`) builds CLI and MCP tools from block operations. Core knows no workflow; stages, TDD and pull requests belong in blocks/templates. Consumers need npm and Node 24.15+ in 24.x or Node 26+ (not 25).

Commands: `package.json`. Guards: `test/structure`.
Agents: use `forge <noun> <verb> --help --json` or `forge catalog describe <noun.verb>` for the full JSON contract.

## Gotchas

- `no-comments` refuses new source/test comments; put reasons in a named test, constant or issue.

- `bun lint` needs canary; `bun fmt` is stable in 1.4.4 via `tools/bun-builtin.ts` (exits 1 with an upgrade hint otherwise). `bun check` needs Bun 1.4.3+.
- Owner rule (2026-11-03): CI is the test gate; no local test suites. Local checks: lint, format check, typecheck, build. Prove red then green in CI. No local git hooks; never bypass failing checks.
- Work in a git worktree under `.worktrees/`, based on the fetched `origin/main`.
- Internal RFCs, planning docs, ideation and E2E evidence logs go in private `harshanandak/forge-kb` (zero CI), not `docs/work/` in this public repo.
- Commit with conventional titles (`feat:`, `fix:`, `docs:`, `chore:`, `refactor:`, `test:`, `ci:`). The pull request title is checked and becomes the squash-merge title and the changelog line.
- After cloning, run `forge skills sync`. People run `/forge-loop`; models read `.agents/skills/forge-loop/SKILL.md`.
- Checks: PASS exits 0; FAIL 1; INCOMPLETE/NOT_EXECUTED 2. Non-PASS keeps the receipt with `ok:false`.

## Standards

Read [CODING_STANDARDS.md](CODING_STANDARDS.md) before writing or reviewing code, adding a dependency or test, or retiring something. Most rules are guarded in `test/structure`.
Review guidelines: check every diff against [docs/review-guidelines.md](docs/review-guidelines.md).
Context Docs live in `docs/context/` (frontmatter schema `schemas/context-doc.json`).
Index and orient packet library: `src/blocks/work/context-docs/`.
