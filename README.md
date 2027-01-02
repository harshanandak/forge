# Forge

Forge is a local-first toolkit for coding agents to coordinate tasks, save
decisions and verify changes.

Forge keeps a work ledger on your machine: agents and people create issues,
claim them so work does not collide, comment with progress, save memory and
decisions, and record check receipts before changes land. The same block
definitions supply the CLI commands, generated agent skills and the tools an
MCP client can call.

Forge coexists with the tools you already use rather than replacing them: it
records claims, checks, and receipts alongside GitHub Issues, Linear, or Jira,
and its CLI and MCP surfaces work from T3 Code, Claude Code, Codex, Cursor, or
any other MCP-capable agent harness. Forge is the work ledger and authority
layer those tools can share, not a new place your existing tracker data must
move to.

> **Which version is this page about?** The package was renamed from
> `forge-workflow` to `@southbrick/forge`; the installed command still stays
> `forge`. **v0.0.17 (npm latest)** was the last release published under the
> old name. Anything marked **unreleased on main** below exists only in this
> repository's `main` branch (current through 18 Dec 2026) and is not in
> v0.0.17, until the first release under the new name promotes it.

## Install

Install Git and Node.js 24.15 or later in the 24.x series, or Node.js 26 and later.
npm comes with Node.js. Run this in a terminal.

```sh
npm i -g @southbrick/forge
forge --help
```

Migrating from the old name needs no other change: uninstall the old global
package if you have it (`npm uninstall -g forge-workflow`), install
`@southbrick/forge` as above, and keep using `forge`. Your projects, stores,
and configuration are untouched — only the npm package name changed. Local
imports change with it: `forge-workflow/runtime` is now
`@southbrick/forge/runtime`, and likewise for the other `forge-workflow/*`
entry points.

Alongside the main package, Forge publishes five small platform packages —
`@southbrick/forge-linux-x64`, `@southbrick/forge-linux-arm64`,
`@southbrick/forge-darwin-arm64`, `@southbrick/forge-darwin-x64`, and
`@southbrick/forge-win32-x64`. You never install those directly: npm pulls the
one matching your platform as an optional dependency of `@southbrick/forge`,
and the install step copies its native client into place.

Two runtime choices are worth knowing about (unreleased on main):

- **Local daemon on by default.** `forge <command>` first asks a per-user
  local daemon for read answers, so repeated commands start fast. Set
  `FORGE_DAEMON=0` to opt out and run every command in-process. The daemon
  serves reads only, exits after 10 idle minutes, and every operation it
  declines still runs in-process. See
  [docs/reference/hot-path-performance.md](docs/reference/hot-path-performance.md).
- **Pure-Node install.** Two install-time choices, reinstall to change them:
  `FORGE_RUNTIME=node` keeps the `forge` command on Node — the postinstall
  step then skips copying the native client and repointing the command, but
  npm still downloads the matching platform package. To download no native
  binary at all, add `--omit=optional`
  (`npm i -g @southbrick/forge --omit=optional`) so the platform packages are
  never fetched.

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
Forge built from `main`; `issue ready` and `issue show` work in v0.0.17. The
same applies to the other Dec 2026 additions below — the on-by-default local
daemon, `memory list` and `decision show`, and the hosted parity features —
which ship on `main` ahead of the next npm release.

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

[Use your PC and laptop together](docs/two-computers.md) for remote files, tools, settings and shared issues.

## How Forge works

A template sets up blocks in `.forge/config.yaml`. The same block definitions
supply CLI commands, generated agent skills and the tools an MCP client can call.
Checks run the commands declared or detected for your project. Gates can use
those check results to decide whether a change can proceed.

The published npm releases support local projects: the project store and
device store live on your machine. If Forge reports a missing registered store,
restore it from backup. On `main` (unreleased on main), the same operations
also run against hosted Forge projects — see [Forge cloud](docs/reference/cloud.md)
for the hosted pilot, its unified `/mcp` endpoint, and its limits. See the
[local release runbook][release] and [security policy][security].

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
  reports. Cloud credentials, host pins and the reply cache also live there.
  If you already set `FORGE_DEVICE_ROOT` to a different directory, log in or
  connect again under that root. Do not commit either store. In containers and cloud machines, put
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

On `main` (unreleased on main), Forge also keeps the project store out of Git
by itself. When it creates a project store, including with `forge store reinit`,
or upgrades an existing one, it adds `/.forge/state.sqlite*` to the repository's
`info/exclude` file inside `.git`, with the project's folder in front when the
project is in a subfolder. That file is local to the clone and never committed.
Forge writes nothing if Git already ignores the store, and never changes the
index. If Git still does not ignore the store, or already tracks it, the
result's `warnings` say what to do. Projects created by an older build are
covered at their next store upgrade; until then, add the rules above yourself.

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
- **Upgrade an imported template:** run
  `forge template upgrade delivery --expect-revision <revision>` (or add
  `--dry-run`) to take unchanged updates, keep edits, and drop removed keys.
- **Undo a template import:** read the current revision with `forge config show`,
  then run `forge template remove harsha/delivery --expect-revision <revision>`
  and re-run `forge skills sync`. Removing the template removes its config
  file when nothing else remains.
- **Undo a throwaway demo:** delete the demo folder. Its project store is
  inside the folder.
- **Undo a store upgrade:** restore the pre-upgrade project and device store
  backups that Forge saved, as described under Upgrade and rollback below. Issue and comment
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

On `main` (unreleased on main), a write that has to upgrade an existing store
first saves a copy of it and names that copy in the result's `warnings`:

| Store   | File                                  | Backup                                                      |
| ------- | ------------------------------------- | ----------------------------------------------------------- |
| Device  | `records.sqlite` in the device folder | `records.sqlite.before-<migration>-<id>` beside it          |
| Trust   | `trust.sqlite` in the device folder   | `trust.sqlite.before-<migration>-<id>` beside it            |
| Project | `.forge/state.sqlite`                 | `.forge/state-backups/state.sqlite.before-<migration>-<id>` |

A running `forge board serve` writes the notice to its stderr instead. If the
backup fails, the write is refused and the store stays as it was.
`.forge/state-backups/` holds a `.gitignore` that keeps its contents out of Git.
Forge never deletes these backups. Remove them yourself once you no longer need
to go back.

To go back to a backup:

1. Stop every Forge process, including `forge board serve` and the daemon.
2. Move the store file and any `-journal`, `-wal` or `-shm` file with the same
   name beside it to another folder, together. A journal left behind could be
   applied to the restored store.
3. Leave every `.before-*` backup where it is.
4. Copy the backup you chose to the store's own file: for the device and trust
   stores, `records.sqlite` or `trust.sqlite` in the same folder; for a project,
   from `.forge/state-backups/` to `.forge/state.sqlite`.

Anything saved after the upgrade is not in the backup. Restoring an old
`trust.sqlite` also brings back trust that was revoked after the upgrade.

To try another Forge build without touching your own device store, set
`FORGE_DEVICE_ROOT` to a new, empty private folder outside any Git work tree.
`FORGE_HOME` does not isolate a run.

Retain migration `003_device_session_identity`. To roll back, restore both
pre-upgrade backups and run the older build. Existing leases without a device
still accept their original actor and session.

## Install and network

When npm runs the install lifecycle, Forge uses one postinstall hook that copies its matching native client into place and repoints only stock npm-shaped `forge` entries after that binary runs. To keep Forge on Node, set `FORGE_RUNTIME=node` while installing: the hook then skips the copy and repoint, although npm still downloads the platform package. To download no native binary at all, install with `npm i -g @southbrick/forge --omit=optional`. Both are install-time choices: reinstall to change them.
Its native dependency `koffi` runs an install script that tries a prebuilt binary and falls back to building from source.

After installation, `forge <command>` asks the per-user local daemon first
(unreleased on main); the daemon is local to your machine and device root, and
`FORGE_DAEMON=0` turns it off for every command in that shell.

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

Unreleased on main, two reads join search: `forge memory list` lists notes
(newest first, with kind, scope, and tag filters), and `forge decision show <id>`
prints one decision with its full text and reasoning chain. For hosted
projects the same reads are the `memory_list` and `decision_show` MCP tools
(the matching `forge cloud …` commands refuse with `UNAVAILABLE` and point
there), so a hosted note or decision is listed and shown over MCP. Cloud
notes always belong to the project — the `level` is fixed to `project`
there; device notes stay on the machine that wrote them.

## Device reports

Use `forge report create "The status output is missing the next action"` to file
a one-line report about Forge. `--kind` accepts `bug`, `wrong`, `suggest`, or
`missing`. Forge stores a best-effort redacted summary in device state and returns a
fingerprint and count. Repeating the same report increments its count.
Leave secrets, project names, and file contents out of your report.

Report filing works outside a Forge project. To expose it to an MCP client,
add `report.create` to the `expose` list under `mcp` in the project's Forge
configuration.
Read-only MCP sessions cannot file reports.
See the [report guide](src/blocks/report/README.md) for debug setup and `forge report show <fingerprint> --bundle`.

## MCP

Forge uses the project in its start folder. Outside a project, Forge asks legacy
MCP clients that support roots for one local directory and otherwise keeps the
start folder, including with 2026-07-28 clients. Restart Forge to switch projects.

After importing the delivery template, add this section to `.forge/config.yaml`
to expose the issue and check commands as MCP tools.

```yaml
mcp:
  expose: [issue, check]
```

Run `forge mcp install --client cursor` to preview `~/.cursor/mcp.json`.
Close Cursor and repeat with `--apply` to write only `mcpServers.forge`,
then restart Cursor. The file must be strict JSON with unique keys.
Save any customized Forge entry before adding `--replace`. To undo,
remove `mcpServers.forge` or restore the saved entry.

Run `forge mcp install --client t3-code` for manual setup. In T3 Code,
open Settings > Tools and add a stdio server named `forge` with the shown
command and arguments. Start a new agent session. To undo, remove the
server there. Forge never accesses T3 Code settings and refuses both
`--apply` and `--replace` for this client.

Configure your MCP client to start `forge --mcp` as a stdio server from the
project folder.

To send a smaller tool list on connect and keep write calls off the generic
`catalog_call` verb, opt in to the compact profile:

```yaml
mcp:
  profile: compact
```

When installed, admitted and allowed by your `expose`, `budget` and `readOnly`
settings, compact lists the local discovery tools plus `issue_orient`,
`issue_preflight`, `issue_comment`, `issue_claim`, `issue_release`,
`issue_close` and `memory_add` (with your `toolPrefix` if set). Other
operations are omitted from the tool list. Listed tools carry no output schema;
`catalog_describe` returns it for any operation it can show. Reads that your settings expose stay
callable through `catalog_call`; add `expose: [issue]` to reach experimental
ones such as `issue.show`. Any operation that declares effects is refused there,
dry runs included, so per-tool approval prompts can tell reads from writes.
Remove `profile: compact` or set `profile: legacy` and reconnect to restore the
full tool list.

Forge admits up to eight concurrent tool executions per stdio connection.
When all slots are occupied, a new execution receives `MCP_BUSY` immediately.
Wait for a call to finish, then try again. Protocol checks, tool listing,
`catalog_list`, `catalog_describe` and `catalog_search` stay available while the
server is full.

Cancelling a request stops its runtime invocation and releases its slot after
cleanup. Any writes already committed at the cancellation point remain in
place. A command already sent to cloud authority may still run after the local
wait ends. Check the affected state before repeating a cancelled write.

### Hosted MCP (unreleased on main)

A hosted Forge project also serves MCP over HTTPS, so an agent harness can
work a cloud project without a local checkout. One unified endpoint covers
every project the caller is authorized for:

- **Unified endpoint:** `POST /mcp` on the Forge cloud origin, with OAuth
  discovery at `/.well-known/oauth-protected-resource/mcp`. Each tool call
  names its project with a `project` parameter; `list_projects` returns the
  projects this caller may use. When the caller is authorized for exactly one
  project, `project` may be omitted. Per-project endpoints remain available
  at `/p/<project>/mcp`.
- **Parity tools:** hosted clients get the issue tools (including `create`
  under a `parent` and behind `dependsOn`, `orient`, and one-call
  `orient_and_claim`), the memory and decision tools (`memory_add`,
  `memory_search`, `memory_show`, `memory_list`, `decision_propose`,
  `decision_list`, `decision_show`), the custom-block registry (`block_register`,
  `block_list`, `block_show`), and `submit_feedback`.
- **Safe retries:** most write tools may carry an `intent_id` (custom-block
  invocations and `submit_feedback` do not accept one). Repeating the write
  with the same `intent_id` and the same arguments returns the original result
  without repeating the effect; the same `intent_id` with different arguments
  is refused. Send a new `intent_id` to make a genuinely new write — and check
  state before repeating a `submit_feedback` call after a lost reply, since
  it can record a second report.

Point any MCP client that supports remote servers at the unified endpoint and
complete its OAuth flow; no Forge install is needed on the client machine for
hosted tools. See [Forge cloud](docs/reference/cloud.md) for the full hosted
reference, admission limits, and the Mintlify page
[Cloud and hosted MCP](docs-site/cloud-and-hosted-mcp.mdx).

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

## TypeScript and local MCP batches

Run `forge catalog --dts > forge.d.ts` to export visible operations as
`ForgeCatalog`. Use `ForgeCatalog["catalog.describe"]["input"]` for the argument
type. Runtime validation still applies.

Set `FORGE_MCP_BATCH=1` when starting `forge --mcp` to add `catalog_batch`.
It is off by default. When enabled, the list omits optional display titles for
existing tools to stay within the same byte limit. Send one to eight calls, for example
`{"calls":[{"name":"catalog_list"},{"name":"catalog_describe","arguments":{"op":"catalog.list"}}]}`.
Only reads are allowed, including through `catalog_call`. Batches cannot nest.
Use `catalog_describe` with `catalog.batch` for the full output schema.
Results follow input order. The first failure stops execution and later entries
say `not_run`. Cancellation or the 60-second deadline stops scheduling and
signals the active call. A cancelled MCP request can suppress the reply.
The 256 KiB response budget includes text and structured content. If a result
would exceed it, Forge reports its completion without its payload and stops.
