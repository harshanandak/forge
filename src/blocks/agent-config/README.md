# Agent configuration

The Agent configuration block keeps one set of instructions, skills and MCP servers for every coding agent you use.
Keep them in their own folder and enable the block in that folder's `.forge/config.yaml`.

```yaml
blocks:
  agent-config:
    source:
      builtin: forge/agent-config
```

`agent-config.yaml` in the same folder names what each agent gets:

```yaml
schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: [claude, codex]
  instructions: [instructions/shared/behavior.md]
  skills: [skills/*]
  mcp: mcp/servers.json
```

Keep each kind of file in its own folder: `instructions/`, `skills/`, `mcp/`, `routing/`, `workflows/`, `hooks/` and `secrets/`.

`forge setup check` checks the folder, verifies its trust status against this device, and compares instruction files with your home folder. It writes nothing. The `sync` lines use local Git status and the last fetched upstream, without fetching. They report ahead, behind, split or uncommitted changes. On a clean checkout at or behind upstream, “pulled, not applied” means the folder digest differs from the device’s applied record or no record exists. Git status excludes submodules and disables external clean filters. An unavailable status does not change the check verdict.

- `files` lists each instruction file. Your copy is `missing`, `same`, `different` or `unreadable`. A linked file counts as unreadable.
- `servers` lists the MCP servers each agent would get. They are not compared with your settings yet.
- `skills` lists the skills the folder holds.
- `variables` lists the environment variables that remote MCP servers need. Forge does not read their values.
- `unsupported` lists targeted agents without MCP support.
- `excluded` appears only when a server selects no agent in the profile and lists those servers.
- `blocks` lists the optional blocks named by the bundle and whether this device has approved each one.
- `trust` reports whether this bundle matches the device's trusted pin or a valid signed `bundle.pin.json`.

In `mcp/servers.json`, each HTTP or stdio server can select a subset of the profile's harnesses. Omit `harnesses` to target the whole profile. A stdio command can be a string or a map keyed by `linux`, `darwin` and `win32`. The current OS needs its own entry when a supported agent is targeted. All platforms share `args` and `env`.

```json
{
  "mcpServers": {
    "docs": {
      "harnesses": ["claude"],
      "command": { "linux": "docs", "darwin": "docs", "win32": "docs.exe" },
      "args": ["serve"]
    }
  }
}
```

`forge setup init` binds this device to the folder's profile and optionally pins an Ed25519 owner public key under `FORGE_DEVICE_ROOT`. It requires attended owner confirmation and refuses cross-profile rebinding.

`forge setup trust` approves the folder's whole-bundle digest at a monotonically increasing revision on this device. It requires attended owner confirmation.

`forge setup apply` acquires `<FORGE_DEVICE_ROOT>/agent-config.lock`, verifies the whole-bundle digest and monotonic revision on every run, refuses missing HTTP MCP environment variables or unowned local edits (`DRIFT_LOCAL_EDIT`), writes a pre-write journal under `FORGE_DEVICE_ROOT`, atomically updates targets, verifies post-write digests, and returns `agent-config.changed`.

Skills are written to `~/.agents/skills/`, and when `claude` is listed in `profile.harnesses` they are also written to `~/.claude/skills/` under the same ownership, journal, drift and rollback rules. Hooks are written to `~/.agents/hooks/` and workflows to `~/.t3/workflows/`. When a standalone file previously owned by Forge under one of those four folders is dropped from the bundle (or when `claude` is removed from `profile.harnesses`), apply deletes it if its content still matches the owned digest and refuses with `DRIFT_LOCAL_EDIT` if it was edited locally. The routing policy is written to `~/.agent-state/forge-routing-policy.json`. Earlier versions wrote it to `~/.agent-state/routing-policy.json`. The next apply moves it under the same rules, and `forge setup route` keeps using the old file until then. If another tool has since replaced a file Forge wrote at the old path, apply refuses with `DRIFT_LOCAL_EDIT` and leaves it alone: move that file aside, apply, then put it back. Files Forge never owned, shared files such as `CLAUDE.md`, and files reached through links are never deleted. Rollback restores deleted files byte for byte from the private backup, and an interrupted apply unwinds deletions. Entries listed in `skills/external.json` are not installed by Forge; apply returns a `MANUAL_STEP` notice naming them.

`forge setup apply --non-interactive` skips attended approval only when the current whole-bundle digest exactly matches this device's trusted digest and the trusted revision is not lower than the last applied revision. It never trusts or pins a bundle. If the bundle is not already trusted in this way, it refuses with `INPUT_CONFLICT`; run `forge setup trust` in an attended terminal first.

## Optional blocks

Set `blocks: blocks/optional.json` under `profile` to carry the list of optional blocks you use:

```json
{ "schemaVersion": "forge.agent-config-blocks/1", "blocks": [] }
```

Each of at most 64 entries has exactly these fields: `id` (listed once), `package`, an exact `version`, the `digest` that `forge block add` reports, and `effects`. A changed list changes the whole-bundle digest, so each device must trust it again. Forge reads and pushes only the file you name in `blocks/`. If you rename or drop it, commit the old file's removal with git.

`forge setup check` reports each block as `admission_required`, `grants_required` or `approved` for that exact digest. `device_approved` covers device grants only when the project has no enabled copy. `forge setup apply` returns one `MANUAL_STEP` notice with the commands for the blocks still missing approval. Neither installs, admits or grants a listed block.

## Routes

The optional `bannedModels` list accepts up to 512 distinct model names. Matching ignores case and outer whitespace and compares the entire name, so `opencode/fast` and `fast` are distinct. A banned model invalidates the policy even on an unused or explicit-only target.

Run `forge setup route --role build --json` from the trusted configuration folder after applying it. The result contains a primary target and ordered eligible fallbacks. Each target includes its provider, model and options. Targets and inline matrix rows may specify an `account` using the target ID syntax. Primary and fallback choices preserve that ID. Provider restrictions cover every account, and quota pacing still uses the pool. Unknown roles exit 6. Missing or inconsistent trust, placement, installed policy or committed state exits 4. The command writes nothing.

`forge setup route` also accepts `--size small|normal|hard` and `--explicit '["<targetId>"]'`. When a quota snapshot exists — `FORGE_QUOTA_SNAPSHOT` (absolute path) or `<home>/.agent-state/quota-snapshot.json` — eligible fallbacks are reordered by pool pace: surplus pools first, hot pools demoted except for hard work, exhausted pools excluded. Targets marked `explicitOnly` resolve only when named in `explicit`, and models matching `fable` must be `explicitOnly`. The `quota` result block reports the snapshot time, size, per-candidate action and any snapshot warning; when every eligible route is exhausted the command refuses and names `retryAt`.

Add the following fields under `profile` to bind identities and placements to the approved bundle. Each placement key must match a policy target ID. Use the approved zone, provider and model for each target, including fallbacks.

```yaml
routing: routing/policy.json
routingScope:
  user: owner
  zoneOrOrg: personal
  project: demo
  placements:
    main: { zoneOrOrg: personal, provider: codex, model: alpha }
```

With a single project, omit `--project` or pass its exact name. To configure several projects, replace `project` and `placements` with the following map under `routingScope`. Run `forge setup route --role build --project demo --json` or supply `project` in the MCP request. Only the selected project's placements apply, even for explicit targets. Projects can share targets. Editing any project changes the digest and makes the whole file untrusted until you trust and apply it again.

```yaml
projects:
  demo:
    placements:
      main: { zoneOrOrg: personal, provider: codex, model: alpha }
  tools:
    placements:
      main: { zoneOrOrg: personal, provider: codex, model: alpha }
```

For this example, save the following policy in `routing/policy.json` before trusting and applying the bundle.

```json
{
  "schemaVersion": "forge.routing-policy/2",
  "providers": {},
  "roles": { "build": { "target": "main" } },
  "targets": { "main": { "provider": "codex", "model": "alpha" } }
}
```

Before changing a target, apply copies every file it will replace into `<FORGE_DEVICE_ROOT>/agent-config-backups/<backupId>/` with owner-only permissions and records the backup id, patched keys and digests in the same apply journal. The backup folder is device state, never the synchronized configuration folder.

`forge setup rollback` requires attended owner approval and undoes the latest journaled apply. JSON and YAML settings are restored key by key so unrelated keys added after apply survive; whole files restore byte-for-byte from their backup, and files created by that apply are removed. If Forge-owned content changed after apply, that entry is refused and the command exits nonzero unless `--force` is explicit. A pending journal from an interrupted apply is unwound before apply or rollback continues. Rollback leaves the folder commit and trust approval in place.

`forge setup backup-delete --backup-id <id>` requires attended owner approval and permanently purges one private backup directory. Unknown ids and ids outside the backups root are refused.

`forge setup migrate` audits legacy per-harness memory without writing anything. A dry run is the default; the scan is bounded to the fixed-depth Claude `.claude/projects/*/memory/*.md` layout, at most 128 project folders and 128 memory files per source, with each file capped at 64 KiB. Symlinks, special files, unreadable files, invalid UTF-8 and oversized files are skipped and counted. The result reports home-relative source paths with entry counts, byte counts, secret-hit counts from the same scanner used for configuration bundles and a complete or incomplete scan state; secret-shaped path segments are redacted, matched text is never printed, and secret-bearing entries produce `MANUAL_STEP` notices. `harnesses` optionally restricts the audit by harness name. An explicit `dryRun:false` currently refuses because no device-memory service is reachable from a foreground setup operation. Legacy source files are never modified or deleted.

The packaged `forge-agent-config-start` skill is the portable bootstrap companion: an agent uses it for the read-only check and dry-run memory audit, then hands the owner the attended init, pull, trust and apply sequence. It does not widen operation authority; every mutating operation still belongs to the owner, including rollback, backup deletion and synchronization writes.

## Harness hygiene

`harnessHygiene` projects documented harness settings into the same plan, journal and ownership digest flow as instructions and MCP servers. Global flags apply to every profile harness; a flag inside `overrides.<harness>` replaces only that flag for that harness. Omitting a flag leaves it unmanaged. A `true` flag writes the documented opt-in or opt-out value. A `false` flag writes the documented inverse value where one exists; for Pi it appends the documented negative modifier so an explicit replacement selection keeps its baseline. Unrelated keys are preserved, malformed JSON or YAML refuses the whole apply, and a local edit to an owned key refuses as drift.

The allowlist is deliberately small:

| Harness | Flag                   | File                        | Key                                                       | `true` projection      | `false` projection                            | Documentation                                                                      |
| ------- | ---------------------- | --------------------------- | --------------------------------------------------------- | ---------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------- |
| claude  | `disableBuiltinMemory` | `~/.claude/settings.json`   | `autoMemoryEnabled`                                       | `false`                | `true`                                        | [Claude settings reference](https://code.claude.com/docs/en/settings-reference)    |
| claude  | `enableCodeMode`       | `~/.claude/settings.json`   | `env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE`                  | `"1"`                  | `"0"`                                         | [Claude environment variables](https://code.claude.com/docs/en/env-vars)           |
| claude  | `enableToolSearch`     | `~/.claude/settings.json`   | `env.ENABLE_TOOL_SEARCH`                                  | `"true"`               | `"false"`                                     | [Claude environment variables](https://code.claude.com/docs/en/env-vars)           |
| gemini  | `disableBuiltinMemory` | `~/.gemini/settings.json`   | `experimental.autoMemory`                                 | `false`                | `true`                                        | [Gemini settings](https://geminicli.com/docs/cli/settings/)                        |
| pi      | `enableCodeMode`       | `~/.pi/agent/settings.json` | `defaultTools`                                            | include `+codemode`    | append `-codemode` when the tool is active    | [Pi settings](https://docs.pi.dev/latest/settings)                                 |
| pi      | `enableToolSearch`     | `~/.pi/agent/settings.json` | `defaultTools`                                            | include `+tool_search` | append `-tool_search` when the tool is active | [Pi settings](https://docs.pi.dev/latest/settings)                                 |
| hermes  | `disableBuiltinMemory` | `~/.hermes/config.yaml`     | `memory.memory_enabled` and `memory.user_profile_enabled` | `false`                | `true`                                        | [Hermes memory](https://hermesagent.com/docs/user-guide/features/memory)           |
| hermes  | `enableToolSearch`     | `~/.hermes/config.yaml`     | `tools.tool_search.enabled`                               | `"on"`                 | `"off"`                                       | [Hermes tool search](https://hermesagent.com/docs/user-guide/features/tool-search) |

Gemini is not a full profile harness in this block. Its row is resolved when `overrides.gemini` is present, with unset Gemini override flags inheriting the global flags.

Every other harness and flag pair writes nothing and returns a `notices` entry with code `MANUAL_STEP`, the harness, the flag and a plain instruction. Codex is manual even for documented keys because its settings are TOML and this block has no TOML parser dependency. Antigravity, OpenCode, Hermes code execution, Pi memory and T3 have no documented exact key in this allowlist.

Keep the folder in a private git repository to sync it between devices. Both sync operations run `git` through the process port (the `process` slot, `external:process`), resolve `git` from your `PATH`, and pass your environment through untouched, so your existing SSH agent, credential helper and `GIT_SSH_COMMAND` keep working. Forge never stores keys.

Use `forge setup pull --apply` to preview, fast-forward and apply with one typed confirmation. An owner key requires a valid signed pin. Otherwise confirmation approves the exact digest locally. After rollback, run the command again to reapply. A clone whose tracked files were checked out with converted line endings is refused before confirmation; make sure `git status` shows no changes, then in the top folder of the settings repository run `git config core.autocrlf false`, `git rm -r -q --cached .` and `git reset -q --hard` to switch conversion off and check the files out again.

`forge setup pull` fetches the configured remote branch, checks the manifest at the commit resolved from `FETCH_HEAD` and runs `git merge --ff-only` with that commit. Without flags it only updates the folder: it never touches trust, applied state, the apply journal or your harness files, so you still run `forge setup trust` and `forge setup apply` yourself afterwards. It refuses a dirty working tree, a missing upstream and diverged history, and reports the `before` and `after` commit ids with `changed`.

`forge setup push --message <message>` requires attended owner approval. It first runs the same secret-free validation as `forge setup check`, so a bundle containing a secret is never committed. It then stages only the configuration folders and files (`hooks/`, `instructions/`, `mcp/`, `routing/`, `secrets/`, `skills/`, `workflows/`, `agent-config.yaml`, `bundle.pin.json` and the file named by `blocks`), commits with your message, and runs `git push`. When nothing changed it still pushes and reports `committed: false`.

The first sync on this version trusts the remote history as it stands then. After a successful sync, Forge records the accepted commit on this device for the folder path, remote and branch. Pull and push refuse if the remote branch disappears or its history no longer contains that commit. For a deliberate rewrite, review a fresh clone and keep using its new path. Before any commit is recorded, push can create a branch confirmed absent on the remote.

Devices with an owner public key require a valid owner-signed `bundle.pin.json` to trust or apply a bundle.

Both operations refuse when this device is bound to a different profile, and refuse until `forge setup init` has bound this device to the folder's profile.

The check fails if a file contains a secret. Write a reference such as `secret://personal/docs` instead.

A stdio MCP server whose environment uses declared references is started through a secret provider. Choose a provider explicitly in `secretBlock`. Doppler requires both project and config:

```yaml
secretBlock:
  provider: doppler
  project: agents
  config: dev_personal
```

Deadbolt is an alpha, experimental alternative for people who already run its daemon. It is gated so a bundle must say:

```yaml
secretBlock:
  provider: deadbolt
  experimental: true
```

Forge turns `secret://personal/docs` into the Deadbolt reference `deadbolt://personal/docs` and passes it only in that server's `--env` arguments. In Deadbolt's two-part reference form `personal` is the item and `docs` is the field. Forge never reads or writes the secret value and supplies only the variables that server declares. Deadbolt has no project, config or exact only-secrets flags; the reference itself is the scope, and Deadbolt also resolves any inherited environment variable whose value is a reference.

Deadbolt's documented install and release targets are macOS and Linux, so treat Windows use as immature until upstream ships and documents it. Deadbolt devices ordinarily synchronize directly while they are awake. For a VM that sleeps, back the vault with Deadbolt's blind S3/R2 remote sync (or WebDAV) so another device does not have to be awake at the same time; the remote store sees only signed and sealed vault frames. Keep Doppler unless you specifically choose this alpha path.

## Session orientation

Enable the work and agent-config blocks. Send the session JSON with an absolute cwd and session_id to `forge --hook hook.session-start`. It runs the packaged issue commands with Node, reads up to 1,000 open issues for a live session claim, and returns its orientation pack or up to five ready issues. When the memory block is enabled, the project preflight comes first; if it cannot be read, one line says so and the session still starts. Retry the same hook after a failure.

Send tool events to `forge --hook hook.pre-tool-use`. Check `result.decision` for allow or deny and show `result.message` on denial. The exit code reports invocation success. Each destination needs its own project and session stamp in the device orientation directory. Reads need none.

Send completed tool events to `forge --hook hook.post-tool-use` with the Forge JSON result in tool_response.stdout or tool_response.structuredContent. Run `forge --hook hook.stop` before stopping. A block decision at Stop or deny before git push names an issue that needs a successful comment or close for its latest claim generation. Use the same session and project for all events. Only JSON results carrying the current generation count. Comments report the live generation and closes include it in the lease. Push checks follow Git?s -C directory changes.

Snapshot pools can use any configured pool name, provider/model pair or provider, in that order of precedence. Missing usage, usage older than six hours and usage past reset produce `state: "unknown"` unless a live cooldown excludes the pool. `quota.chosenWithoutUsage` flags an unknown primary.
