# Forge sandbox seal

Run the seal immediately before publishing a Linux sandbox image or checkpoint.
Publish only when it exits 0.

```sh
node sandbox/forge-sandbox.mjs seal --manifest /path/to/manifest.json
```

The default manifest is `/etc/forge-sandbox/manifest.json`. Use the
[`forge.sandbox/1` schema](manifest.schema.json) and remove group and world write
permission from the file. The launcher used for the check is the first name in
`launcher.names`, under `launcher.bin`.

## What the seal inspects

- The invoking home, the manifest user's home from `getent passwd`, and any
  configured `FORGE_DEVICE_ROOT` for Forge device state. An explicit
  `FORGE_DEVICE_ID` and a saved approval at the manifest or
  `FORGE_SANDBOX_APPROVAL_FILE` path also refuse publication.
- The clone's common Git directory for Forge's account target, applied record,
  lock and owned include. Either the marker or the include path is sufficient
  to refuse publication.
- GitHub CLI's `hosts.yml` in its default, `GH_CONFIG_DIR`, or
  `XDG_CONFIG_HOME` location, Git's stored credentials, and the GitHub CLI token
  environment variables. The common Git config is also checked for credentials
  in remote URLs, rewrite URLs and authorization headers.

Keep standing grants and persisted sandbox device configuration under
`.forge-sandbox` in a home or checkout, or under `/etc/forge-sandbox/runtime`.
The seal refuses those directories and checks for `.env` and `.env.local` in
the homes and checkout using metadata only.

Findings use root labels and known relative paths, such as
`[home]/.git-credentials`, or name the environment variable. They omit
absolute roots and credential values.

For a present clone, the launcher must report `ACCOUNT_UNBOUND` from
`accounts check --json`. That check runs with an empty temporary home and device
root. The seal removes the temporary directory after the check. An orphaned
include with no target or account records still refuses publication.

The seal resolves `getent` and Git through standard system directories. It
verifies linked worktree pointers before reading the common config. Additional
Git config includes and per-worktree config cause a refusal without reading
those files.

Keep account binding and credentials out of the image. Bind each provisioned
box through Forge's account flow on first boot.

## Exit status

The seal writes one JSON object to stdout.

| Exit | Meaning                                                                                              |
| ---- | ---------------------------------------------------------------------------------------------------- |
| 0    | The seal passed.                                                                                     |
| 20   | The seal found saved state or could not establish that the clone is unbound. Stop before publishing. |
| 30   | A prerequisite for home inspection is unavailable.                                                   |
| 40   | The manifest or command arguments are invalid.                                                       |
