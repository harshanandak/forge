# Forge sandbox seal

Image publication stays gated until all seal checks and the launcher probe are
wired together. This slice provides the manifest and image state checks.

Use the [manifest schema](manifest.schema.json) for
`/etc/forge-sandbox/manifest.json`. The file must be regular, valid UTF-8, and
writable only by its owner.

The state scan refuses saved approvals, runtime files, identity variables and
relocated Forge or GitHub CLI configuration. An empty identity environment
variable is treated as absent. Findings omit absolute roots and credential
values.
