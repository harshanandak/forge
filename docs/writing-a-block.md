# Writing a block

Start with `examples/hello-block/`, also included in the `@southbrick/forge` npm
package. It has five block files, a `package.json` and no dependencies:

- `forge.block.json` declares the block and its operations.
- `input.schema.json` requires a nonempty text `name` and rejects unknown fields.
- `output.schema.json` requires a text `message` and rejects unknown fields.
- `docs.json` describes `hello.say`, with a working input/output example.
- `index.cjs` exports a CommonJS object keyed by operation name. Its handler
  receives `{input, config, services, signal, deadline}` and returns JSON
  (or a Promise of JSON). This handler only needs `input`.

`docs.json` maps each operation name inside `operations`. `title` and `summary`
are required; `description` and `examples` add help and runnable examples.
For `hello.say`, the complete shape is:

```json
{
  "operations": {
    "hello.say": {
      "title": "Say hello",
      "summary": "Greet someone by name.",
      "description": "Returns a greeting without reading or writing external state.",
      "examples": [
        {
          "input": { "name": "World" },
          "output": { "message": "Hello, World!" }
        }
      ]
    }
  }
}
```

The guide runner checks this shape against the canonical docs schema and uses
it in the packed journey. Replace `hello.say` with your declared operation name.

## Manifest fields

`schemaVersion: forge.block/1` selects the manifest contract. `id` is
`publisher/name`; replace `example.org/hello` with your own identity. Publishers
such as `forge`, `forge.tools` and `dev.forge` are reserved for the blocks Forge
ships: using one, even for a copy of a shipped block, returns `NAME_RESERVED`. `version`
is a semantic version. `authorAbi: forge.author/v2` and
`profile: trusted-action/v2` select the current handler contract.
`entry` names the self-contained CommonJS file; it cannot require dependencies.
`docs` names the operation documentation file. Paths are relative to the block
directory and must stay inside it. Forge captures these files and the schemas
into a digest before executing code.

`operations` maps `noun.verb` names to declarations. For `hello.say`:

- `input` and `output` name the JSON schemas for the handler's argument and return.
  An output schema may set `"x-cli-output": "value"` to print the returned JSON
  directly, with `null` producing no stdout; passing `--json` prints the common
  result envelope instead, with `"result": null` for `null`. `"x-cli-output": "pretty"`
  prints two-space JSON with a trailing newline even with `--json`. Failures still
  print the error envelope; MCP and hooks keep their normal envelopes.
- `context: stateless` requires no project state or lease.
- `timeoutMs: 1000` declares a one-second handler budget, adjustable in config.
- `effects: []` declares no external effects; admission alone grants no effects.
- `idempotent: true` says repeating the operation has the same effect.
- `retryKey: true` (optional) lets a caller send `intent_id`, so a retry within 24
  hours returns the first result. Use it only when one `putNext` makes the whole effect. Built-in blocks
  that number their own records can name one with `receiptKey` in `putMany`.
- `callers: [human, agent]` allows both caller kinds to invoke it.
- `foregroundOnly: true` (optional) lets the operation run only as a command typed in a
  terminal. It needs `callers: [human]` and no `retryKey`; otherwise
  `block check` and `block add` refuse the block. Admission, grants, schemas and the
  deadline apply as usual. Forge refuses it before the handler runs when input, output
  or errors are redirected, in an agent session, and for calls from MCP, servers,
  hooks, workflows, `catalog call`, `block dev` or another block.
  This does not prove that a person is there: another program in the same account can
  imitate a terminal.
- `stability: stable` marks the public operation contract stable.

A block may declare `distribution` using `forge.distribution/1` or
`forge.distribution/2`. In version 1, `manifest.publish` asks to publish
the block's manifest, and `state` names the state the block wants shared with
its `scope` (`user`, `org` or `project`), `protection` (`standard` or `e2ee`)
and a `schema` file captured inside the block directory; `containsSecrets`
requires `e2ee`, and `state` requires `publish: true`. The declaration is a
request only: it grants nothing, enables no sync and changes no runtime
behaviour. Unknown fields, including any `rpc` declaration, are refused.

For device-only records, declare `context: device` on the operation and obtain
`forge.state@1` from core. That capability writes the device store. In Forge
0.0.1, a project connected to Forge cloud refuses unsupported local project-state writes,
including `forge.project-state@1` project selection from a device operation.
Project and leased operations need a cloud version of the block. Keep shared
records in project state. Broader cloud support is tracked in forge-1345.

For records that belong to a project but must stay on this device, require
`forge.device-project-state@1` and keep `context: project`. It has the methods and
limits of `forge.state@1`, and writes need the same `<noun>:write` effect. It works
the same with or without Forge cloud: these records are never synced or enrolled,
and connecting or disconnecting changes nothing about them. Core splits them by
block and by the project id in `.forge/project.json`; the block cannot choose
either. Two clones of one project on a device have the same id, so they share the
records. Without a project id every call is refused until `forge project init`.
A block whose operations write must not also require `forge.state@1`: those
operations then count as project writes too, and a cloud-connected project refuses them.

### Private project notes

Set `blocks.memory.config.projectNotes` to the installed outside block id, for
example `example.org/journal`. Admit its digest, then at a terminal run
`forge config grant <digest> --effects '["project-notes:write"]'`.
Approval trusts this code with your account rights for this project and device.
Approve again after a code change. Clear the setting to switch back or **before
downgrading**. Switching leaves both stores intact.

Use trusted-action/v2 with only `forge.device-project-state@1` and two project
operations named after the last part of the id. Allow human and agent callers.
`journal.add` takes `{text}`, writes with `journal:write` and returns `{id}`
(a stable positive integer up to 999999999). `journal.search` has no effects,
takes `{query}` and returns `{hits: [{id, text, updatedAt}]}` with up to 50
matches and UTC timestamps. Forge marks hits as unreviewed and names the block.
Only plain new notes and searches at project level (explicit or configured) use this store,
even when connected to cloud. Use built-in memory for rules, edits and sharing.

The explicit `forge.state@2` contract returns Promises for `get`, `put`,
`putMany`, `range`, `history`, `count` and `max`. `range` and `max` correspond
to v1's `listRange` and `maxNumber`; v2 has no unbounded `list` or `events`.
The author entry point exports `AsyncStateClient`, `AsyncStoreLevels`,
`AsyncProjectStore` and `AsyncPeerLookup`. Await every v2 data call, including
writes and aggregates. Revision and batch read-set options retain v1 semantics.

`forge.project-state@2` selects this host's project and registered peers with
async state handles. Peers stay read-only; reads never mint an identity,
register a project or create a store. The local bridges wrap the existing
client and levels provider, sharing their owner, grant checks and lifetime.
The local storage work remains synchronous beneath the Promise interface.
These capabilities prepare the local layer; bound provider selection and
memory activation follow separately. Existing v1 consumers stay synchronous.

The remote record provider is implemented but **not selected by assembly yet**;
it adds no advertised capability or dispatch path in this stage. Memory remains v1.
Its reads pin one namespace version across point absence, pages and aggregates.
Each accepted commit consumes its read dependencies; per-item commits use distinct IDs.
An unknown outcome blocks new plans and keeps the exact request bytes and ID for replay.
Replay also pins the credential's token ID; a changed or missing principal cannot settle it.
A replay is settled only by acceptance. A fresh attempt clears pending only when dispatch
never started or its first send received an audited definite refusal. The allowlist covers
input/context/auth admission, unknown routes and revision/input conflicts; unfenced lease
answers, INTERNAL, UNAVAILABLE and unusable answers remain ambiguous. Retry hints do not
prove rollback. Once any send is ambiguous, every later failure preserves the frozen request.
Credential lookup and context/signal preflight precede the principal guard; that guard and
dispatch tracking run immediately before transport entry, using the same credential lookup.
Local read-set conflicts discard the plan. Other proven pre-dispatch failures preserve it;
missing credentials clear a fresh pending request and leave an unknown replay pending.
After dispatch, transport failure, timeout, cancellation and malformed responses cannot
prove rollback. Ambiguous outcomes preserve the decoded error code with `reconcile_first`.
Reconciliation may remain blocked if the original credential or namespace admission
cannot be restored; a fresh request ID is not a repair for an unresolved write.
Only a known conflict permits a logical retry with a fresh plan; replayed acceptance
requires fresh subsequent reads because the receipt may describe an older snapshot.
Cached methods enforce invocation abort/deadline, propagated to the checked record client.
The next slice selects both state and project-level slots before local project acquisition,
adds bound-peer fencing and uses the validated manifest UUID's first 16 dashless hex
characters as the stable note prefix. Historical note-prefix mapping remains a separate
lead-tracked follow-up; this provider never translates local note IDs.

Input fields whose names map to reserved CLI flags, such as `text`, `json`,
`help`, `input` or `dryRun`, must be passed using `--input JSON`. For an operation
`greet.shout` with a `text` field, use `npx forge greet shout --input '{"text":"quiet"}'`
(Windows PowerShell 5.1: `npx forge greet shout --input '{\"text\":\"quiet\"}'`).
`--text` selects human-readable output; it cannot supply the input field.

For optional fields and other contexts, see the canonical
[manifest schema](https://github.com/harshanandak/forge/blob/main/schemas/block.json)
and [operation schema](https://github.com/harshanandak/forge/blob/main/schemas/operation.json).

Unexpected handler errors keep their public code, message and retry posture; `BLOCK_EXECUTION_FAILED` adds `error.observed.cause`: the constructor `name`, limited to 200 UTF-8 bytes, plus optional `code` matching `^[A-Z0-9_]{1,40}$` and `syscall` matching `^[a-z_]{1,40}$`. It never carries the message or stack, which can hold paths and secrets.
Free-text error messages are omitted because they may contain credentials or private paths. Frames outside the block are omitted.

## Request sharing by stream

This is a request and nothing is shared yet. Undeclared streams stay on the device.
Version 2 has no `state` field, so blocks that use `block enroll` should stay on version 1 for now.
Use `forge.distribution/2` to declare 1 to 16 streams. Each name is a single
kebab-case segment local to the block. The manifest ID and local name together
identify the stream, so two blocks can both declare `cooldown`.
For example, a router can ask for its cooldown list to follow the user.

```json
{
  "distribution": {
    "schemaVersion": "forge.distribution/2",
    "streams": {
      "cooldown": {
        "scope": "user",
        "kind": "record",
        "offline": "queue",
        "schema": "schemas/cooldown.json",
        "containsSecrets": false
      }
    }
  }
}
```

Each stream needs all five fields. Choose `user` or `project` scope. A `record`
can request `refuse` or `queue` while offline. A `log` requires `queue`.
The schema must be a relative path to a valid JSON Schema inside the block.
Forge captures it in the block digest. Only `containsSecrets: false` is allowed.
Readers must preserve unknown fields they find in stream data.

## Check, add, admit, use

Use Node 24.15+ in the 24.x line, or Node 26+, and Git. In a scratch Git project,
install locally with `npm install @southbrick/forge` (or `npm install <tarball>`).
Copy `node_modules/@southbrick/forge/examples/hello-block` to `./hello-block`.
Run the following from that project. `npx` uses the locally installed executable.
With a global installation, the equivalent commands start with `forge`.

<!-- The packed journey executes this sequence from the installed guide. -->

```sh
npx forge block check ./hello-block
npx forge block add ./hello-block
npx forge block admit <digest>
npx forge hello say --name World
```

A block that enforces a rule can say so with `"enforces": {"<point>": "<config pointer>"}`
in its manifest. `forge laws check` then counts a law at that point as enforced only
when the block is enabled, loads, and the law's values sit under that config subtree.

`check` succeeds with `ok: true`, a `blockId` of `example.org/hello`, a
`sha256:` digest and `admitted: false`; it executes no handler and registers
nothing. `add` writes the block source to `.forge/config.yaml`, then returns
`ok: true`, exit 0, and `result` containing the `blockId`, `digest`,
`admitted: false` and `next: npx forge block admit <digest>`. Human-readable
output (`--text`) shows that exact `next` command too. Replace `<digest>` with
the same digest returned by `check`.
The first `admit` refuses with `APPROVAL_REQUIRED` (exit 1), returning
`result.request` with an `id`, `ask` and `binding`. Ask the owner `ask` in chat and
wait for their reply. Retry `npx forge block admit --input` with JSON containing
the same `digest` plus `approval: {request, quote, source: {harness, thread}}`.
Use the request id and the owner's verbatim reply; add a source message id or link
when available. Requests expire after 24 hours and can be used once for the exact
operation and arguments. `config grant` and `store reinit` use the same flow.
The CLI caller `human` means local CLI process; it does not authenticate consent.
MCP cannot admit code. An approved retry returns `admitted: true`.
The final command returns `ok: true` and
`result: {"message":"Hello, World!"}`. Each command runs in a fresh process.

A person at a terminal (stdin and stderr are terminals, no agent session) is asked to
type the prompt's `confirm <operation> <code>` phrase. Scripts and CI with no
agent session can skip both once the owner approves `forge owner policy --input '{"unattended":["block.admit","config.grant"]}'`,
which writes `owner.json` in the device folder. `store reinit` never reads it.

Changing captured files changes the digest: check, add and admit again after
reviewing the new code. Bad manifests return `INPUT_INVALID`, exit 6, the manifest
path and one sentence per failing field, including spelling suggestions. Fix
every reported field and rerun `check` before proceeding.

If the block declares `distribution.state` with scope `project`, a person can also
run `npx forge block enroll <block id>`. It approves the block's storage in this
project on this device only, and syncs nothing yet. The request shows the number of records
and their inline size against `runtime.sharedInlineBytes` in `.forge/config.yaml`
(default 65536 bytes); being over the limit is reported, never blocked. Blocks that
need `e2ee`, other effects or other interfaces are refused. `block reconcile` shows
the result as `storageApproved`.

Run `npx forge block withdraw <block id>` to remove that approval without a prompt.
State, admission, grants, other devices and any hosted approval are unaffected.
Enrolling again asks for approval. Both commands are human-only and unavailable over MCP.

## Remove a block

`npx forge block remove <name>` takes the custom block under that key out of
`.forge/config.yaml`, even when its files are missing. It is refused while another
block, a value or a law names it. `--dry-run` shows the change; pass its
`previousRevision` as `--expect-revision` to refuse a file edited in between. Files,
records and approvals stay; `kept` lists them. Over MCP, set `mcp.expose: [block.remove]`.

## Check it as a package

An optional block in this repository lives in `blocks/<name>/` and must work
without the repository. From a checkout, after `bun run build`, run
`bun tools/check-block-package.ts <folder>`. It packs the folder, installs it
offline in a new project that has an identity and nothing else, then checks, adds, admits, grants and runs it.
The folder needs a `package.json` with a `name`, the manifest's `version`,
`"private": true` and a `files` list naming the manifest and every file it names.
Install scripts are refused, and so is any `require` or `import` left in `entry`.
`docs.json` needs an example for one operation that runs in that project.

## A block that is its own program

A tool that already exists can stay a separate program under its own name and
publisher. Give the block the profile `external-process/v1` and an `external`
section instead of `authorAbi` and `entry`: the protocol (`mcp-stdio`, MCP over
stdin and stdout), one self-contained `.mjs` or `.cjs` file inside the block,
fixed arguments, the names of the environment variables it wants, and the exact
tool each operation calls. The tool's schemas must equal the operation's schema
files. `examples/external-hello` is a complete example; run it with
`GREETER_REGION` set.

Every operation declares `external:process`, plus `environment:read` when it asks
for variables, so nothing starts before a person admits the block and grants
those effects. Each call starts the approved bytes in a new process, makes one
tool call, then ends the program and the processes it started. On Linux and
macOS, a process that starts its own session is not stopped. The program runs
with your own user rights; Forge does not sandbox it. It gets only the variables
the manifest names, plus `SystemRoot` on Windows, never Forge's own or ones that
look like credentials.

## Second machine or resumed VM

Git carries your block source files and relative-path configuration in
`.forge/config.yaml`. Approval and effect grants stay per device in that
machine's trust store, keyed by the captured digest. A rebuilt VM starts with an
empty trust store, so every custom block starts unapproved there.

After checking out the repository or waking a VM:

1. Run `npx forge block reconcile` to see each configured custom block's status
   (`ready`, `source_missing`, `invalid`, `admission_required`,
   `grants_required` or `cloud_unsupported`), any missing effects, and the exact
   commands to fix it. `reconcile` is read-only: it never runs block handlers or
   changes config, trust or grants. For a block that needs approval, `admittedBefore`
   lists its earlier digests that were approved in this project and are still
   admitted, and compares the effects granted to them with the ones declared now.
   Earlier version numbers and operations are not recorded, so they are `unknown`.
2. Approve each block and grant any missing effects using the `next` commands
   it prints (`npx forge block admit <digest>` and `npx forge config grant ...`).
   On a cloud-connected project, `reconcile` also lists operations that save
   project state in `cloudBlockedOperations`. Those are not supported there yet,
   and grants do not fix them, so it prints no grant command for them. A block
   with nothing else left to fix has the status `cloud_unsupported`; its other
   operations still work.
   The printed commands are quoted for POSIX shells and PowerShell 7.3 or later.
   In Windows PowerShell 5.1, escape the inner quotes: `'[\"alpha:write\"]'`.
3. Run your block command as usual. Running a block still rechecks trust itself
   regardless of what `reconcile` reported.

Forge's own built-in blocks follow the same manifest and schema rules, but
they are checked once, at Forge build time, and shipped packed (metadata and
schemas in one bundled file inside the `@southbrick/forge` package) instead
of being re-validated from disk on every start. Your blocks always go
through `forge block check` above before admission.
