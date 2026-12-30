---
id: start-here
kind: doc
title: Start here
status: active
classification: public
links: [context-docs]
updated: 2026-12-30
---

# Start here

## What Forge is for

Forge (`@southbrick/forge`, command `forge`) is a local-first toolkit that gives coding agents and people one
shared work ledger: create issues, claim them so work does not collide, comment with progress, save memory and
decisions, and record check receipts before changes land. The same block definitions supply the CLI commands,
generated agent skills and MCP tools. Forge sits beside the trackers and agent harnesses you already use
rather than replacing them.

Forge is not a replacement for GitHub Issues, Linear or Jira, and it is not a code editor or a test runner.
Local work needs no cloud account; the optional hosted path is in [docs/reference/cloud.md](../reference/cloud.md).
Mesh file and tool sharing is not a sandbox: the guard stops honest mistakes, not a determined caller
(see [docs/mesh.md](../mesh.md)).

## First use in one project

You need Git and Node.js 24.15 or later in the 24.x series, or Node.js 26 or later. Install the CLI, import
the delivery template (the setup step, which enables the work, memory, check, agent and accounts blocks in
`.forge/config.yaml`), then create, claim, comment on, check and close your first issue:

```sh
npm i -g @southbrick/forge
forge --help
forge template import delivery
export FORGE_SESSION=demo-session
forge issue create --title "First task" --kind task
forge issue claim demo-1
forge issue comment --body "Implementation started." demo-1
forge check run
forge issue close demo-1 --without-receipt "Demo done; no pull request in this throwaway repository."
forge issue show demo-1
forge issue ready
```

In a real project the issue ends with its merged pull request instead:

```sh
forge issue link demo-1 --relation delivers --url <pr-url>
forge issue close demo-1 --receipt <receipt-id>
```

Use the id your own `forge issue create` returned in place of `demo-1`. In a terminal Forge supplies the
default session for claims; in scripts set and reuse the same `FORGE_SESSION`. `forge check run` runs the
project test script and records a receipt whose `result.id` is the receipt id. Use `--without-receipt` only
when there is no pull request. Every command prints a JSON envelope such as
`{"ok":true,"op":"issue.create","result":{...}}`. Run `forge <noun> <verb> --help` or add `--json` for the
machine-readable contract.

## Memory

Memory stores notes for one device or one project. Device notes are visible from every project on that
machine; project notes belong to this project.

```sh
forge memory add --level device "Remember the release checklist"
forge memory search "release checklist"
forge memory list
forge memory show device/note-1
forge memory add --input '{"level":"device","text":"Never force-push shared branches.","tags":["rule"]}'
forge memory rules
```

A note tagged `rule` is a rule: it is meant to be read at session start and followed. Only the owner at a
terminal can confirm or change a rule; an agent can only propose one. `forge memory rules` prints the short
session-start pointer; `forge memory rules --input '{"notes":true}'` includes the confirmed rules. Put the
pointer in your harness instructions so agents load memory on start. See
[memory-rules.md](../../templates/delivery/harness/memory-rules.md) and the
[memory block reference](../../src/blocks/memory/README.md).

## Several devices

A home is a shared authority for a project. Enable the built-in `forge/serve` block in `.forge/config.yaml`
as shown in [docs/serve.md](../serve.md), then run from the project folder:

```sh
forge serve up --data-dir ../my-home --project my-project
```

`forge serve up` creates or resumes a home, checks project access and serves until you press Ctrl+C; keep
`admin.token` under `--data-dir` private. Use `--port` or `--host` to change the default `127.0.0.1:8787`
address; `forge serve start` serves an existing home on all addresses. See [docs/serve.md](../serve.md) for
backup, restore and connecting a client with `forge remote connect`. The serve block's operations are marked
`experimental` in `src/blocks/serve/forge.block.json`, and `docs/product.md` places the serve commands outside
the supported release.

Pair two devices from terminals:

```sh
forge mesh invite
forge join
forge join --port <port>
```

Run `forge mesh invite` on the inviting device and `forge join` on the other, then paste the invitation line
when asked. Both commands require a person at a terminal. Pairing makes both devices trust each other.
For a new device it also turns on device access and the search on the local network; sharing folders and tools
stays off. `forge join --port <port>` uses a local SSH forward. [docs/mesh.md](../mesh.md) also
describes the steps by hand.

What is off until you turn it on:

- `forge mesh listen` answers only on `127.0.0.1` until you add `--on lan` or `--on tailscale`.
- Folder listing is off; `forge mesh files on` turns it on and `forge mesh files off` stops it.
- Remote tool use is off; save a server with `forge mesh tools add <name> --program <path>`, then enable it
  with `forge mesh tools on` (and stop it with `forge mesh tools off`). Enabling tools gives every paired
  device the power of your OS account.
- Serve device requests are off unless you run `forge serve start --data-dir <dir> --device-requests <project>`
  (see [src/blocks/serve/README.md](../../src/blocks/serve/README.md)).
- MCP tools are off until you list them under `mcp.expose` in `.forge/config.yaml` and start `forge --mcp`
  (see the MCP section of the README).
- The local read daemon is on by default on main; set `FORGE_DAEMON=0` to turn it off for that shell.

Some `main` commands are marked **unreleased on main** in the README, including `forge issue orient`,
`forge memory list`, `forge decision show`, the on-by-default daemon and hosted MCP parity: they exist on
this commit but not in the last npm release.

## Blocks

Forge is assembled from blocks. The built-in blocks under `src/blocks/` are accounts, agent, agent-config,
board, check, cloud, memory, mesh, policy, project, report, serve and work. A block declares its operations,
input/output schemas and docs; those declarations produce the CLI command, generated skill and MCP tool
together. Use `forge catalog list` and `forge catalog describe <noun.verb>` to see what is available.

To write your own, start from `examples/hello-block` and follow
[docs/writing-a-block.md](../writing-a-block.md). In a scratch project:

```sh
forge block check ./hello-block
forge block add ./hello-block
forge block admit <digest>
forge hello say --name World
```

`forge block check` validates without running the handler and returns a digest. `forge block add` copies the
block into `.forge/config.yaml`; `forge block admit <digest>` asks the owner to approve that exact code.
Changing captured files changes the digest, so check, add and admit again. Most operations, including the
work, check, mesh and serve commands, are marked `stability: experimental` in their `forge.block.json`;
`docs/product.md` records which features ship or are beta, so check a command's `--help` or the product
record before relying on it.

## Where to look next

| Topic                                        | File                                                             |
| -------------------------------------------- | ---------------------------------------------------------------- |
| Overview, install, first run, MCP, memory    | [README.md](../../README.md)                                     |
| Repository rules and gotchas for agents      | [AGENTS.md](../../AGENTS.md)                                     |
| Coding standards                             | [CODING_STANDARDS.md](../../CODING_STANDARDS.md)                 |
| Review guidelines                            | [docs/review-guidelines.md](../review-guidelines.md)             |
| Writing a block                              | [docs/writing-a-block.md](../writing-a-block.md)                 |
| Self-hosted home, backup, remote connect     | [docs/serve.md](../serve.md)                                     |
| Devices, pairing, files, tools               | [docs/mesh.md](../mesh.md)                                       |
| Serve block reference                        | [src/blocks/serve/README.md](../../src/blocks/serve/README.md)   |
| Memory block reference                       | [src/blocks/memory/README.md](../../src/blocks/memory/README.md) |
| Context Docs and frontmatter                 | [docs/context/README.md](README.md)                              |
| Product status and command list              | [docs/product.md](../product.md)                                 |
| Cloud and hosted MCP (outside local support) | [docs/reference/cloud.md](../reference/cloud.md)                 |
| Workflows and preflight                      | [docs/workflows/README.md](../workflows/README.md)               |
| Dependencies and why each exists             | [docs/dependencies.md](../dependencies.md)                       |
