# Services for captured blocks

Blocks declare required interfaces in `forge.block.json`. Assembly supplies them through
`services.<slot>`; slot names are chosen by the block. The binding target is `core`.
Configuration selects existing capabilities; it cannot construct a provider. These
providers are mechanisms shared by blocks, with no command or account policy.

```json
{
  "requires": [
    { "slot": "process", "interface": "forge.process@1" },
    { "slot": "files", "interface": "forge.files@1" },
    { "slot": "environment", "interface": "forge.environment@1" },
    { "slot": "crypto", "interface": "forge.crypto@1" },
    { "slot": "output", "interface": "forge.runner-output@1" }
  ]
}
```

Only `core` is connected automatically when it is the sole provider. Non-core providers must be bound explicitly with `blocks.<name>.bind: { <slot>: <instance> }`; optional slots stay unbound when omitted. Forge cannot run calls between blocks yet, so the CLI and MCP server refuse a slot bound to another block. Bind core explicitly with `bind: { process: core, files: core, environment: core, crypto: core, output: core }`
when a composition has competing providers. Ordinary imports use the exported types
from `@southbrick/forge/runtime`; captured entry files use type-only imports.

## Supplied output

`forge.runner-output@1.0.0` supplies the existing `RunnerOutputPort` for requirements
declaring `forge.runner-output@1`. Its only method is
`parse(stdout: string, stderr: string, report: "auto" | "json" | "exit-code")`.
It returns `{ kind: "recognized" | "unknown" | "malformed", testCount: number | null,
failed: number | null, detail: string }`. The block selects the report format; this
service only parses supplied strings. It has no process, file, environment or state
access and requires no effects. It works in stateless operations, follows invocation
cancellation and deadlines, and is revoked with the invocation. The neutral port and
pure parser are imported unchanged from the check lane; no check policy is added to
assembly.

## Cloud login

The standard Worker entry points refuse cloud requests until the v3 launch. Existing rehearsal and custom deployments can still use this service and are outside the supported boundary of Forge 0.0.1.

`forge.cloud-login@1.0.0` supplies `login(input)` for the `forge/cloud` block. It runs the device login
against one Forge cloud project over HTTPS, saves the credential in the private `~/.forge/cloud` file and writes
the project's `.forge/cloud.json` binding last. It requires the `files:write` and `external:forge-cloud`
effects on the current operation, follows the invocation's cancellation and deadline, and never returns the token.
It sends no bearer token and follows no redirect. It also supplies `logout(input)`, which needs only `files:write`.

## Process

`forge.process@1` implements the existing `ProcessPort` unchanged and adds `cwd`, the
host project root. `resolve(program, env)` probes PATH/PATHEXT without launching.
`run(resolved, argv, options)` requires `external:process` on the current operation and
its admission grant. Every launch needs this effect, including observational Git/gh
commands: a generic provider cannot infer whether arbitrary arguments mutate the
machine. Handlers additionally declare their domain and external mutation effects.

Options explicitly include `cwd`, the full child `env`, `timeoutMs`, and
`maxOutputBytes`; `stdin` and `signal` are optional. There is no implicit environment
inheritance. Arguments are arrays, never shell command strings. The host merges the
runtime signal with the caller signal, caps command timeout at the invocation
deadline, and takes containment from the operation. Runtime tracks pending calls,
stops supervised descendants, and drains them before returning. Strict containment
uses the existing `processContainment: strict` declaration and fails before activation
on unsupported hosts. Declared operation timeouts and instance `operationTimeouts`
remain the outer budget.

## Files and snapshots

`forge.files@1` requires project or leased context for the assembly's project root.
It exposes `root` and `roots: { project, git, common }`. Git resolves the current
worktree's private Git directory and the clone's common directory; this supports
linked worktrees without treating their `.git` pointer as a directory.

```ts
read(path: string, maxBytes: number, area?: "project" | "git" | "common"): string | undefined;
inspect(path: string, area?: "project" | "git" | "common"):
  { regular: boolean; executable: boolean; size: number } | undefined;
write(path: string, text: string, options?: {
  area?: "project" | "git" | "common";
  expected?: string | null;
  executable?: boolean;
}): void;
remove(path: string, options?: {
  area?: "project" | "git" | "common";
  expected?: string | null;
}): void;
list(path: string, maxEntries: number, area?: "project" | "git" | "common"): readonly string[];
lock(paths: readonly string[]): { release(): void };
snapshot(input: {
  paths: readonly string[];
  maxBytes: number;
  timeoutMs: number;
  maxOutputBytes: number;
}): Promise<{ head: string; filesDigest: string }>;
```

The default area is `project`. Reads/inspect/snapshot require `files:read` and never
write or create directories. Mutations require `files:write`; declared domain and
external write effects belong to the handler as appropriate. Text reads and writes
use UTF-8. Scripts/config use this API; arbitrary binary inputs are hashed as exact
bytes by snapshot. There is no separate effective-config service: handlers already
receive `args.config`. Git configuration is normally changed through Git's CLI.

`expected: null` means create only when absent. A string means replace/remove only
when the current contents match. Omitting `expected` allows unconditional replacement
or removal. Conflicts throw `INPUT_CONFLICT` with reconcile-first retry advice.
Hook installers use `expected: null`, and uninstallers use the saved owned content.
Mutations acquire the target's exclusive `.lock`. Conditional mutations capture file
identity, size, modification time and content hash, claim the original in a durable
private recovery location, then reverify before publishing or deleting. Publication
and restoration refuse to replace a newly created target. A conflicting original is
kept recoverable when restoration cannot safely complete; backups are removed only
after success. Unconditional replacement uses a private file, fsync and atomic rename.
Executable mode is
supported on POSIX; Windows does not use that bit to decide hook health.

This is not an OS-level compare-and-swap. Native pathname calls cannot atomically
compare arbitrary file contents and mutate that path. Conditional replacement can
briefly expose an absent path; readers must handle that as a retryable observation.
An uncooperative writer holding the original inode, or concurrently replacing an
ancestor directory, still creates an OS-level window. Static link escapes and final
target replacements are tested; adversarial ancestor replacement remains follow-up
work. Do not treat these trusted-project services as an OS sandbox.

`list` reads at most the explicit entry budget plus one before refusing overflow,
never silently truncates, and returns sorted entry names. Its safety ceiling is
1024 entries; `.` selects the area's root. It requires `files:read`.

`lock` requires `files:write` and exclusively creates at most three native `.lock`
files held by the invocation. Relative names use the common Git directory; absolute
names must remain under the verified common or worktree Git metadata roots. Partial
acquisition rolls back. Release is synchronous and idempotent; owned cleanup releases
the raw handles even after handler revocation. File identity and random ownership
markers prevent release from removing pre-existing or replaced locks. Blocks choose
which paths to lock and recheck their domain identity/revision while locks are held.

Paths are relative, reject traversal, absolute paths, symlink/reparse components and
non-regular file reads. Reads reject oversized input before allocating and never
silently truncate. The default per-file safety ceiling is 1 MiB; a host may lower it
with `AssemblyOptions.providers.maxFileBytes`. Snapshot caps the total selected bytes,
includes ordered path identities and missing markers, hashes dirty/untracked selected
files, excludes nothing implicitly, and rejects duplicate paths. It checks exact HEAD
before and after capture and refuses drift or missing HEAD. The digest covers the
selected bytes, not an atomic repository-wide snapshot; callers recheck before acting.

## Project records on this device

`forge.device-project-state@1.0.0` supplies the `forge.state@1` client over the device
store. Every operation of a block that requires it must use project or leased context.
Core derives the storage namespace from the block identity and the project id in
`.forge/project.json`, so other blocks and other projects see nothing, while clones and
worktrees of one project on a device share the records. Writes need the operation's
`<noun>:write` effect. They are not project writes, so a project connected to Forge
cloud allows them; the records are never synced, enrolled or sent to a server.

## Artifact store

`forge.artifact-store@1` keeps copies of project files on this device. File bytes never pass through the block.
Hosted and self-hosted servers run no installed blocks, so they cannot reach it.

| Method                                             | Returns                                            | Effects                                                         |
| -------------------------------------------------- | -------------------------------------------------- | --------------------------------------------------------------- |
| `putFile(key, path, { maxBytes })`                 | `{ digest, size, created, scanned, personalData }` | `artifact-store:write`, `files:read`                            |
| `getFile(key, path, { expectedDigest, maxBytes })` | `{ size }`                                         | `artifact-store:read`, `files:write`                            |
| `viewHtml(id, key, expectedDigest, personalData)`  | Simplified text for attended `artifact.view` calls | `artifact-store:read`                                           |
| `stat(key)`                                        | `{ size }` or `undefined`                          | `artifact-store:read`                                           |
| `delete(key)`                                      | whether bytes were removed                         | `artifact-store:write`                                          |
| `offer(key, digest, devices)`                      | `{ digest, key, size, devices }`                   | `external:share-artifacts-with-devices`                         |
| `withdraw(digest, device?)`                        | whether an offer changed                           | `external:share-artifacts-with-devices`                         |
| `offers()`                                         | the block's own offers                             | `external:share-artifacts-with-devices`                         |
| `fetch(digest, device, { maxBytes })`              | `{ key, digest, size, scanned, personalData }`     | `external:fetch-artifacts-from-devices`, `artifact-store:write` |

`key` is a lowercase version 4 UUID. `path` follows the `forge.files@1` rules: relative to the project, a regular file,
no `..` and no links. Git's and Forge's own folders are refused. `getFile` only creates a new file, and a failed or
cancelled copy leaves none. `maxBytes` can lower the 32 MiB cap but not raise it. `putFile` with an existing key returns
`created: false` when the bytes match and refuses different bytes. Digests are `sha256:` plus lowercase hex.

`putFile` checks text for secrets before it stores anything and refuses a match with `SECRET_FOUND`. Text it cannot
check is refused too. An email address or phone number alone is stored with `personalData: true`. Text means valid
UTF-8 without a NUL byte; anything else is stored unchecked with `scanned: false`. Checking 32 MiB of text took 4 to
26 seconds in a local measurement, so give an operation that accepts full-size text a `timeoutMs` of 120000. When time
runs out the call fails and stores nothing.

Each block id sees only its own bytes in the current project. A missing key and a key that belongs to another block or
project look the same. A project connected to Forge cloud works the same: the bytes stay on this device unless the
block offers them to another one, and nothing is sent to the cloud. The store records no names: the block owns those.

`offer` lets the named devices download one stored artifact of up to 16 MiB. Each device must be a peer in this
device's settings, and at most 64 can share one artifact. Offering again adds devices. `withdraw` stops one device, or
all when none is named. A block can offer, list and withdraw only its own artifacts in the current project. Deleting an
artifact withdraws its offers. A cancelled delete changes nothing or does both. If the disk fails after the offers are
withdrawn, the error says that sharing ended. This effect is separate because it lets bytes leave the device.

`fetch` downloads an artifact that the same block offered on another device, in the same project, and stores it under a
new key. `maxBytes` can lower the 16 MiB cap. The bytes must match `digest` and pass the same secret check as `putFile`.
If a download fails or is cancelled, Forge tries to remove any unused copy. If the error or cleanup warning reports a
key, use `stat(key)` to check for the copy and `delete(key)` to remove it in the same block and project.
While device connections are off, `fetch` is refused.

## Verified receipts

`forge.receipts@1` exposes only `get(id)` and `supersededBy(id)`, returning verified `{ id, status, subject, checked }` evidence (`checked` lists each check name with its status), or `undefined` when absent. `supersededBy(id)` returns the newest verified receipt that supersedes the given one for the same subject and a shared check (the check gate's newest-applicable rule), or `undefined` when none does. Damaged receipts are refused; the backing namespace and writes are never exposed.

## Environment and platform primitives

`forge.environment@1` exposes `platform` and `select(names)`. Selection requires
`environment:read`, returns only existing explicitly named variables, and returns a
fresh object. Empty names returns `{}`. PATH, loader variables and credentials are
never implicitly added. Names use the host platform's case rules. Do not serialize
selected credentials into output or persistent state. Hosts may supply a restricted
baseline through `AssemblyOptions.providers.env`.

`load()` samples the machine for one second and returns `{ freeMemoryMb, cpuBusyPercent }`, with CPU time from `os.cpus()` because `os.loadavg` is zero on Windows. It requires `environment:read`, reads nothing from the caller environment and keeps no background timer.

`forge.crypto@1` exposes `sha256(text)` (UTF-8, lowercase hex, no prefix) and
`randomUUID()`. These expose platform primitives absent from the captured VM; parsers,
canonical JSON, receipt policy and other pure functions remain in blocks. Hash input
has a 1 MiB safety ceiling. Neither method needs an I/O effect.

Every service, property and cached method is invocation-scoped. Return, throw, timeout
or cancellation revokes access. Synchronous file work also checks deadlines directly.
Discovery does not construct services. Files and environment add no background
resource; process supervisors exist only while a child runs. Host supervision settings
are configurable through `AssemblyOptions.providers.supervision`; defaults bound cleanup
to 5 seconds, poll to 25 ms, output drain to 250 ms and concurrent supervisors to one.

## Final L12 requirements reconciliation

Compared against the finalized consumer brief (2026-10-19 15:41):

| Need                                                                                        | Disposition                           | Service or boundary                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Git/gh argv, stdin, explicit cwd/env and bounded output                                     | Covered                               | Existing ProcessPort unchanged; missing executables return Unavailable. No network-specific provider.                                                                                    |
| Canonical clone and linked-worktree metadata roots                                          | Covered                               | `files.root` and `files.roots`; Git resolves common and per-worktree directories.                                                                                                        |
| Host environment and platform                                                               | Covered differently                   | `environment.select(names)` and `environment.platform`; only explicitly selected variables are copied, rather than exposing the entire ambient environment.                              |
| Bounded file bytes for hooks/config                                                         | Covered differently                   | Bounded UTF-8 `read`/`write`; invalid UTF-8 is refused. Snapshot hashes exact binary bytes. General binary editing has no consumer here.                                                 |
| Create without overwriting                                                                  | Covered differently                   | `write(..., { expected: null, executable })`; typed conflict replaces a false return.                                                                                                    |
| Remove only owned contents                                                                  | Covered differently                   | `remove(..., { expected: savedText })`; typed conflict preserves changed content and provides reconcile-first advice.                                                                    |
| Executable/regular-file inspection                                                          | Covered                               | `inspect`; final links are not followed.                                                                                                                                                 |
| Bounded directory listing                                                                   | Covered, added after reconciliation   | `list(path, maxEntries, area?)`; explicit budget and 1024-entry safety cap.                                                                                                              |
| Destructive-operation exclusion across native Git writers                                   | Covered, added after reconciliation   | Invocation-owned `lock(paths)` for at most three common/per-worktree metadata `.lock` files, with partial rollback and replacement-safe cleanup.                                         |
| Clone-local Git configuration                                                               | Covered                               | Git CLI through ProcessPort; no special Git-config API or global account switch.                                                                                                         |
| Namespaced, lease-fenced state                                                              | Covered                               | Existing state provider; only the current operation's noun write effect opens writable state.                                                                                            |
| Observational launches without write authority                                              | Covered differently                   | Declare `external:process`, `files:read` and `environment:read` as used. These grant capabilities without manufacturing a domain write grant.                                            |
| Deadline, AbortSignal, strict preflight, partial-open rollback, descendant drain            | Covered                               | Runtime invocation scope plus owned cleanup for internal Git reads and metadata locks.                                                                                                   |
| Optional account/author/committer selection                                                 | Deliberately outside generic assembly | The accounts block owns selection and transient credential handling. Its non-secret clone binding key is `forge.githubAccount`; it does not publish credentials through catalog outputs. |
| Worktree membership, dirty/head checks, provider login verification and uncertain mutations | Deliberately in consumer blocks       | Domain policy uses these generic capabilities; assembly has no GitHub/worktree-specific methods or blind-retry policy.                                                                   |

## Routing input

The shipped `forge/routing` block and owner-approved replacements can bind
`forge.routing-source@1`. Admit the replacement with `forge block admit <digest>`,
then run `forge config grant <digest> --effects '["files:read"]'` at an attended
terminal in this project. The prompt names routing settings and quota state.
An earlier file grant alone does not count. Approval applies to this device,
project directory and exact block digest. Changing code or the manifest requires
fresh approval. Forge does not check a replacement router's answer.

With the `files:read` effect, `await services.routing.read()` returns verified
routing input for the invocation's project directory name. The host selects
the project. Only `setup.route` accepts a checked project argument.
The result contains matching roles and overrides, permitted placements,
routing targets and relevant quota pools. The block receives
owner labels such as `user` and quota pool names. An unknown project returns
`"invalid-project"`, an unverified policy returns `"untrusted"`, and missing
device configuration raises `UNAVAILABLE`. Verification errors can raise
`INPUT_CONFLICT`.
