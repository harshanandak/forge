# Forge

Forge is a local-first toolkit for coding agents to coordinate tasks, save
decisions and verify changes.

Forge keeps a work ledger on your machine: agents and people create issues,
claim them so work does not collide, comment with progress, save memory and
decisions, and record check receipts before changes land. The same block
definitions supply the CLI commands, generated agent skills and the tools an
MCP client can call.

> **Which version is this page about?** `npm i -g @southbrick/forge` installs
> **v0.0.17 (npm latest)**, the local-project release. Anything marked
> **unreleased on main** below exists only in this repository's `main` branch
> and is not in v0.0.17.

## Install

Install Git and Node.js 24.15 or later in the 24.x series, or Node.js 26 and later.
npm comes with Node.js. Run this in a terminal.

```sh
npm i -g @southbrick/forge
forge --help
```

## First run

In a Git repository that already has a commit and a test script, skip to
`forge template import delivery`. To try Forge in a new folder, create a small
npm project with a test script that prints the Node.js version.

```sh
mkdir demo
cd demo
git init
npm init -y
npm pkg set scripts.test="node --version"
npm install --package-lock-only
git add package.json package-lock.json
git -c user.name=Example -c user.email=example@example.com commit -m "Initialize demo"
```

Import the delivery template (this is the Forge setup step), then create,
claim, comment on and close the first issue. `forge check run` runs the
project test script and records a receipt.

```sh
forge template import delivery
export FORGE_SESSION=demo-session
forge issue create --title "First task" --kind task
forge issue claim demo-1
forge issue comment --body "Implementation started." demo-1
forge check run
forge issue close demo-1 --without-receipt "Demo done; no pull request in this throwaway repository."
```

Every command prints a JSON envelope such as
`{"ok":true,"op":"issue.create","result":{...}}`. The new issue's ID is
`result.id` — `demo-1` above, because it is the first issue in the demo folder
`demo` (in this new-repository scaffold the id prefix is the folder name). Use
the ID your own `issue create` returned in place of `demo-1`. Likewise, the
ID in a `check run` result's `result.id` is the check receipt for that commit.

The close above names an explicit `--without-receipt` reason because the demo
has no pull request. In a real project, link the merged pull request with
`forge issue link <id> --relation delivers --url <pr-url>`, then close with
`--receipt <receipt-id>` using the `result.id` from `forge check run`. Forge
refuses a receipt close with no linked pull request and tells you this.

In an interactive terminal, Forge supplies the default session for the claim.
For scripted calls, keep passing the same `FORGE_SESSION` name, as above.

The same flow is scripted end to end in
[examples/first-run](examples/first-run): after `bun run build` in a Forge
checkout, `node examples/first-run/run.mjs` runs it in an isolated temporary
directory (`HOME`, `FORGE_HOME` and `FORGE_DEVICE_ROOT` all point at the temp
dir) and prints each result, including `issue id (result.id): demo-1` and the
closing `PASS` check.

Optional, after the first win: `forge skills sync` writes about 94 generated
files — skills and generated command references in each enabled agent
directory, such as `.agents/skills`. Run it when you want an agent harness to
pick up skills such as `forge-loop`; it is not needed to create, claim or
close issues. Re-running it overwrites edits to the marked generated files,
so treat those files as output, not source.

## Second session

Later, open a new terminal (and a new session name) in the same project and
orient yourself before picking work:

```sh
export FORGE_SESSION=second-session
forge issue create --title "Second task" --kind task
forge issue ready
forge issue show demo-2
forge issue orient demo-2 # unreleased on main
```

`forge issue ready` lists open issues with no blockers and no live claim — here
`demo-2`. `forge issue show demo-2` prints the issue fields, and its claim
once someone claims it. `forge issue orient <id>` returns one local Markdown
pack: title, status, kind, labels, dependencies, typed links, the live claim
and linked Context Docs. It is read-only and makes no network calls.

**Unreleased on main:** `forge issue orient` is in this repository's `main`
branch only. It is not in v0.0.17 (npm latest), so that last command needs a
Forge built from `main`; `issue ready` and `issue show` work in v0.0.17.

## What you can do

- **Track work.** Use `forge issue ready` to find open issues with no blockers or
  live claims. Use `forge issue show <id>` to see an issue and its claim.
- **Set up a coding agent.** `forge template import delivery` adds the delivery
  blocks to project configuration. `forge skills sync` writes skills and their
  command references (see the optional step above). Start with the `forge-loop`
  skill to plan, build, check, and review a change.
- **Check changes before pushing.** `forge check run` runs project checks and
  records a receipt. In a repo with an approved GitHub account binding,
  `forge accounts check` checks the author and committer email on outgoing commits.
- **Check a pull request before merging.** `forge check gate --pr <number>`
  checks GitHub requirements and verifies a passing receipt for the current
  head. See the [check block documentation][checks] for the gate's full rules.
- **Board (optional).** Forge also includes a self-hostable Vercel
  Board-compatible backend: @vercel/board 0.64.0 core 30/30, paging 2/2,
  33/94 rows overall; see [docs/reference/board.md](https://github.com/harshanandak/forge/blob/main/docs/reference/board.md).

Use `forge <noun> <verb> --help` for command examples and arguments. Add `--json`
to help for the machine-readable contract. For the full command list, do not
copy a catalog by hand: use `forge catalog list` and
`forge catalog describe <noun.verb>`, the generated
[product record](docs/product.md), or the per-noun `reference.md` files that
`forge skills sync` writes under `.agents/skills/<noun>/`.

## How Forge works

A template sets up blocks in `.forge/config.yaml`. The same block definitions
supply CLI commands, generated agent skills and the tools an MCP client can call.
Checks run the commands declared or detected for your project. Gates can use
those check results to decide whether a change can proceed.

Forge v0.0.17 (npm latest) supports local projects only. The project store and
device store live on your machine. If Forge reports a missing registered store,
restore it from backup. See the [local release runbook][release] and
[security policy][security].

### Where settings live

- **Project settings:** `.forge/config.yaml` in the repository. Template imports
  and config commands edit it. Commit it.
- **Project identity:** `.forge/project.json` in the repository, written by
  `forge project init`. Commit it — every clone and worktree then shares one
  project id. See [docs/reference/project-manifest.md](docs/reference/project-manifest.md).
- **Machine-local state:** the project store at `.forge/state.sqlite` inside the
  project folder, and the device store at `~/.forge` by default
  (`%USERPROFILE%\.forge` on Windows; override with `FORGE_DEVICE_ROOT`). The
  device store holds device identity, sessions, claims, device memory and
  reports. Do not commit either store. In containers and cloud machines, put
  `FORGE_DEVICE_ROOT` on a disk that survives restarts; otherwise each restart
  becomes a new device that cannot renew or release its earlier claims. Leave
  `device-id` out of images and snapshots: clones that share it count as one
  device, and with the same session they can release each other's claims. If a
  clone must keep the file, give each machine its own `FORGE_DEVICE_ID`.

### Generated files: what to commit and what to ignore

Commit `.forge/config.yaml` and `.forge/project.json` (and `.forge/cloud.json`
if the project is bound to a Forge cloud). Ignore everything else Forge
writes under `.forge/`:

```gitignore
.forge/*
!.forge/config.yaml
!.forge/project.json
!.forge/cloud.json
```

Skills directories are shared rather than Forge-only. `forge skills sync`
writes into each enabled adapter's skills directory (`.agents/skills` by
default, plus mirrors such as `.claude/skills`) and preserves hand-written
or third-party skills there: a folder whose `SKILL.md` lacks Forge's
generated marker, and unlisted files inside a generated folder, are left
untouched. Ignore only the generated files — add the exact paths
`forge skills sync` reports in `result.written` (and, on later runs,
`result.unchanged`) to `.gitignore`, for example
`.agents/skills/issue/SKILL.md` and `.agents/skills/issue/reference.md`.
A blanket `.agents/skills/` or `.claude/skills/` ignore is safe only in a
project that keeps no skills of its own in that directory; own skills
there would be ignored too.

### Safe undo

- **Undo a claim:** from the claiming session, `forge issue release <id>`
  releases that session's lease without closing the issue.
- **Undo generated skills:** v0.0.17 has no command that removes every
  generated skill. To remove only the skills a removed template produced,
  remove the template (see the next bullet) and re-run
  `forge skills sync`: sync deletes the marked files it no longer produces
  in the directories it writes, listed in `result.removed`, and leaves
  unmarked user skills and unlisted files untouched. To remove all
  generated skills by hand, delete — in each skills directory sync wrote
  to — only each `SKILL.md` and `reference.md` containing the exact line
  `<!-- Generated by forge skills sync from the catalog; edits are overwritten. -->`,
  plus any companion files named on the following
  `<!-- forge companions: ... -->` line in that folder's `SKILL.md`.
  Remove a folder only once it is empty. Keep hand-written and third-party
  skills, and unlisted files inside generated folders. Check
  `git status` before deleting so tracked user files are not swept away.
  Re-running `forge skills sync` regenerates the current set and
  overwrites edits to those marked files.
- **Undo a template import:** read the current revision with `forge config show`,
  then run `forge template remove harsha/delivery --expect-revision <revision>`
  and re-run `forge skills sync`. Removing the template removes its config
  file when nothing else remains.
- **Undo a throwaway demo:** delete the demo folder. Its project store is
  inside the folder.
- **Undo a store upgrade:** restore the pre-upgrade project and device store
  backups, as described under Upgrade and rollback below. Issue and comment
  history is a ledger; there is no generic undo command for it.

### Windows private directory

On Windows, device records default to `%USERPROFILE%\.forge`. An override
through `FORGE_DEVICE_ROOT` needs a private directory with safe ancestor
permissions. Forge accepts a device record store owned by
`BUILTIN\Administrators` only for an elevated token whose default owner is that
group. Forge trusts other elevated local administrators.

### Claim identity

Claims belong to a device and session. To keep a claim across scripted calls
on the same device, pass the same `FORGE_SESSION` each time. See the
[work block documentation][work] for session and device identity rules.

## Upgrade and rollback

The store upgrade in 0.0.11 is one-way. Back up both the project and device
stores before upgrading. Upgrade every Forge installation on the machine
together. Older builds can fail with schema or context errors on upgraded
stores, including writes in other projects that use the shared device store.

Retain migration `003_device_session_identity`. To roll back, restore both
pre-upgrade backups and run the older build. Existing leases without a device
still accept their original actor and session.

## Install and network

When npm runs the install lifecycle, Forge uses one postinstall hook that copies its matching native client into place and repoints only stock npm-shaped `forge` entries after that binary runs. To keep Forge on Node, set `FORGE_RUNTIME=node` while installing, or install with `npm i -g @southbrick/forge --omit=optional` so the native client is never downloaded. Both are install-time choices: reinstall to change them.
Its native dependency `koffi` runs an install script that tries a prebuilt binary and falls back to building from source.

Local issue reads and memory searches read local state without sending it
anywhere. GitHub account setup, pull request checks and merges, and issue closes
that verify a linked PR use `gh`. Some lane operations fetch from the configured
Git remote. The project check commands you run can make their own requests.

Outside the v0.0.17 (npm latest) support boundary, [experimental cloud sign-in][cloud] and
cloud-bound issue and lane operations can send requests to the configured Forge
cloud origin.

## Device memory

Use `forge memory add --level device "Remember the release checklist"` to save
a note on this machine, then `forge memory search "release checklist"` to find
it. Device memory works without a Forge project. Project-level notes require
one. See the [memory scope guide][memory] for how Forge finds notes.

## Device reports

Use `forge report create "The status output is missing the next action"` to file
a one-line report about Forge. `--kind` accepts `bug`, `wrong`, `suggest`, or
`missing`. Forge stores a best-effort redacted summary in device state and returns a
fingerprint and count. Repeating the same report increments its count.
Leave secrets, project names, and file contents out of your report.

Report filing works outside a Forge project. To expose it to an MCP client,
add `report.create` to `mcp.expose` in the project's Forge configuration.
Read-only MCP sessions cannot file reports.
See the [report guide](src/blocks/report/README.md) for debug setup and `forge report show <fingerprint> --bundle`.

## MCP

After importing the delivery template, add this section to `.forge/config.yaml`
to expose the issue and check commands as MCP tools.

```yaml
mcp:
  expose: [issue, check]
```

Configure your MCP client to start `forge --mcp` as a stdio server from the
project folder.

Forge admits up to eight concurrent tool executions per stdio connection.
When all slots are occupied, a new execution receives `MCP_BUSY` immediately.
Wait for a call to finish, then try again. Protocol checks, tool listing, and
`catalog_list` and `catalog_describe` stay available while the server is full.

Cancelling a request stops its runtime invocation and releases its slot after
cleanup. Any writes already committed at the cancellation point remain in
place. A command already sent to cloud authority may still run after the local
wait ends. Check the affected state before repeating a cancelled write.

## Owner approval

Forge asks the owner before admitting a block, granting effects, recovering a
store, or forgetting, restoring or adopting memory. A terminal user confirms
the requested operation. An agent asks the owner in chat and relays the reply.
This records consent. Protect local state with operating system permissions.

## Write a block

Follow [Writing a block](docs/writing-a-block.md) and the
[hello block example](examples/hello-block). Forge exports ESM JavaScript and
TypeScript declarations for `node16` and `bundler` resolution. CommonJS consumers
use dynamic `import()`.

## Contributing

New contributors: read [AGENTS.md](AGENTS.md) and the
[coding standards](CODING_STANDARDS.md), then work in a git worktree based on
the fetched `origin/main`. Install dependencies and build the CLI locally:

```sh
bun install --frozen-lockfile
bun run gen
bun run build
```

Before pushing, run the checks in the [contributing guide][contributing]
(typecheck, `bun run check`, `bun run fmt --check`, and lint with the pinned
Bun canary). CI is the test gate. Open a pull request to `main` with a plain
conventional title such as `docs: ...` and fill in the pull request template.

The Mintlify documentation site source is in [docs-site/](docs-site/).
Report vulnerabilities through the [security policy][security].
Forge uses the [MIT License][license].

[checks]: https://github.com/harshanandak/forge/blob/main/src/blocks/check/README.md
[cloud]: https://github.com/harshanandak/forge/blob/main/docs/reference/cloud.md
[contributing]: https://github.com/harshanandak/forge/blob/main/CONTRIBUTING.md
[license]: https://github.com/harshanandak/forge/blob/main/LICENSE
[memory]: https://github.com/harshanandak/forge/blob/main/templates/delivery/harness/memory-rules.md
[release]: https://github.com/harshanandak/forge/blob/main/docs/release.md
[security]: https://github.com/harshanandak/forge/blob/main/SECURITY.md
[work]: https://github.com/harshanandak/forge/blob/main/src/blocks/work/README.md
