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

`forge setup check` checks the folder, verifies its trust status against this device, and compares instruction files with your home folder. It writes nothing.

- `files` lists each instruction file. Your copy is `missing`, `same`, `different` or `unreadable`. A linked file counts as unreadable.
- `servers` lists the MCP servers each agent would get. They are not compared with your settings yet.
- `skills` lists the skills the folder holds.
- `variables` lists the environment variables that remote MCP servers need. Forge does not read their values.
- `unsupported` lists the agents that get no MCP servers from this folder.
- `trust` reports whether this bundle matches the device's trusted pin or a valid signed `bundle.pin.json`.

`forge setup init` binds this device to the folder's profile and optionally pins an Ed25519 owner public key under `FORGE_DEVICE_ROOT`. It requires attended owner confirmation and refuses cross-profile rebinding.

`forge setup trust` approves the folder's whole-bundle digest at a monotonically increasing revision on this device. It requires attended owner confirmation.

`forge setup apply` acquires `<FORGE_DEVICE_ROOT>/agent-config.lock`, verifies the whole-bundle digest and monotonic revision on every run, refuses missing HTTP MCP environment variables or unowned local edits (`DRIFT_LOCAL_EDIT`), writes a pre-write journal under `FORGE_DEVICE_ROOT`, atomically updates targets, verifies post-write digests, and returns `agent-config.changed`.

`forge setup apply --non-interactive` skips attended approval only when the current whole-bundle digest exactly matches this device's trusted digest and the trusted revision is not lower than the last applied revision. It never trusts or pins a bundle. If the bundle is not already trusted in this way, it refuses with `INPUT_CONFLICT`; run `forge setup trust` in an attended terminal first.

Keep the folder in a private git repository to sync it between devices. Both sync operations run `git` through the process port (the `process` slot, `external:process`), resolve `git` from your `PATH`, and pass your environment through untouched, so your existing SSH agent, credential helper and `GIT_SSH_COMMAND` keep working. Forge never stores keys.

`forge setup pull` runs `git fetch` and `git merge --ff-only @{upstream}` in the folder. It only updates the folder: it never touches trust, applied state, the apply journal or your harness files, so you still run `forge setup trust` and `forge setup apply` yourself afterwards. It refuses a dirty working tree, a missing upstream and diverged history, and reports the `before` and `after` commit ids with `changed`.

`forge setup push --message <message>` requires attended owner approval. It first runs the same secret-free validation as `forge setup check`, so a bundle containing a secret is never committed. It then stages only the configuration folders and files (`hooks/`, `instructions/`, `mcp/`, `routing/`, `secrets/`, `skills/`, `workflows/`, `agent-config.yaml`, `bundle.pin.json`), commits with your message, and runs `git push`. When nothing changed it still pushes and reports `committed: false`.

Both operations refuse when this device is bound to a different profile, and refuse until `forge setup init` has bound this device to the folder's profile.

The check fails if a file contains a secret. Write a reference such as `secret://personal/docs` instead.
