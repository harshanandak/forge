# Forge sandbox seal

Run the seal immediately before publishing a Linux sandbox image or checkpoint.
Image publication is gated until both the image preflight and Git and launcher
hardening have landed. After that, publish only when the seal exits 0.

```sh
node sandbox/forge-sandbox.mjs seal --manifest /path/to/manifest.json
```

The default manifest is `/etc/forge-sandbox/manifest.json`. Use the
[`forge.sandbox/1` schema](manifest.schema.json) and remove group and world write
permission from the file. The launcher used for the check is the first name in
`launcher.names`, under `launcher.bin`.

## What the seal inspects

- The invoking and manifest user's homes may contain only regular
  `.bashrc`, `.bash_logout`, `.profile`, and `.zshrc` files. The seal uses
  `getent passwd` from the system search path for the manifest home. Place
  image-time checkouts outside these homes.
- The approval path, saved runtime files, identity environment variables,
  and relocated Forge and GitHub CLI configuration. An empty identity
  environment variable is treated as absent.
- The clone's common Git directory for Forge's account target, applied record,
  lock and owned include. Either the marker or the include path is sufficient
  to refuse publication.
- GitHub CLI's `hosts.yml`, Git's stored credentials, and the GitHub CLI token
  environment variables.

Findings use root labels and known relative paths, such as
`[home]/.git-credentials`, or name the environment variable. They omit
absolute roots and credential values.

For a present clone, the launcher must report `ACCOUNT_UNBOUND` from
`accounts check --json`. That check runs with an empty temporary home and device
root. The seal removes the temporary directory after the check. An orphaned
include with no target or account records still refuses publication.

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
