---
id: start-here
kind: doc
title: Start here
status: active
classification: public
links: [doc-manifest, knowledge-workflow, discovery-standard, roadmap]
updated: 2026-12-13
---

# Start here

Forge (`forge-workflow`, command `forge`) builds CLI and MCP tools from block
operations. This page tells you what to read for your task and nothing else.
Every tracked doc is classified in the [doc manifest](doc-manifest.md).

## Always read (about 5 minutes)

1. [README](../../README.md): install, quickstart, what ships.
2. [AGENTS.md](../../AGENTS.md): repository rules and gotchas for agents.
3. [Roadmap](roadmap.md): what Forge continues, stops starting, does next
   and later, and the reuse order for new capabilities.

## Pick your task

| Task                                              | Read                                                                                                                                               | Then                                                                                              |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| First run (try Forge)                             | README Quickstart                                                                                                                                  | `forge <noun> <verb> --help --json` for any command                                               |
| Operate a project (issues, claims, checks, lanes) | [forge-loop skill](../../templates/delivery/skills/forge-loop/SKILL.md) (installed as `.agents/skills/forge-loop/SKILL.md` by `forge skills sync`) | the skill routes to cut, build, review and land                                                   |
| Extend: write a block                             | [Writing a block](../writing-a-block.md), [examples/hello-block](../../examples/hello-block/)                                                      | [service providers](../reference/service-providers.md), the nearest `src/blocks/<name>/README.md` |
| Contribute to Forge itself                        | [CONTRIBUTING](../../CONTRIBUTING.md), [CODING_STANDARDS](../../CODING_STANDARDS.md), [review guidelines](../review-guidelines.md)                 | guards live in `test/structure/`                                                                  |
| Plan or research a change                         | [discovery standard](discovery-standard.md), [knowledge workflow](knowledge/README.md)                                                             | record outcomes in the [decision log](knowledge/decisions.md)                                     |

## Where the inventories are

- **Features and their support status:** [docs/product.md](../product.md),
  generated from [docs/product.json](../product.json) by
  `bun tools/product/render.ts`. Each feature has a status: `shipped` and
  `beta` ship, `planned` does not, `cut` was removed. The JSON is the
  source of truth; if the Markdown disagrees, trust the JSON. Edit the
  JSON, never the Markdown.
- **Operations (the command surface):** `forge catalog list` and
  `forge catalog describe <noun.verb>` at runtime. Each block declares its
  operations in `src/blocks/<name>/forge.block.json`.
- **Blocks:** one folder per block under `src/blocks/`; eight have a
  `README.md` (accounts, board, check, cloud, project, report, serve, work).
- **Reference for one subsystem:** `docs/reference/` (board, CI tiers,
  cloud, project manifest, service providers, store export, Windows process
  supervision) and [Forge serve](../serve.md).
- **Dependencies and why each exists:** [dependency ledger](../dependencies.md).

## Shipped versus proposed

Only `docs/product.json` (statuses `shipped` and `beta`), the README and
`docs/reference/` describe shipped behaviour. Everything under `docs/work/` is dated planning or
research: a proposal, a plan or evidence, not a promise. Check its status
line and the [manifest](doc-manifest.md) before building from it.
