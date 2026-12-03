# Forge sandbox seal

Image publication stays gated until all seal checks and the launcher probe are
wired together and have landed. Then run
`node sandbox/forge-sandbox.mjs seal --manifest /etc/forge-sandbox/manifest.json`
immediately before publishing a Linux image or checkpoint.

Use the [manifest schema](manifest.schema.json) for
`/etc/forge-sandbox/manifest.json`. The file must be regular, valid UTF-8, and
writable only by its owner.

The manifest declares `skeletonDir`, an absolute path to the image's trusted
shell skeleton. Its `forge.integrity` field encodes a 64-byte SHA-512 digest
as canonical base64 with the `sha512-` prefix.

In both homes, each permitted regular shell file must match the trusted
skeleton byte for byte. Keep the skeleton outside both homes in a directory
owned by root or the seal operator. An absent or unsafe skeleton refuses.
Use direct home paths whose directories can be written only by root or the
home's owner.

The state scan requires the checkout in image mode and detects saved approvals,
identity variables, and relocated GitHub CLI or XDG state. Diagnostics use
fixed location labels and counts. Set relocated state overrides to direct
absolute paths without `..` or symlinks. Their paths and ancestors must be
writable only by root or the override's owner. Place image-time checkouts
outside the homes.

Git inspection checks canonical checkout metadata, the common and sibling
worktree configs, and basic clone settings without following includes.
The first configured launcher must report `ACCOUNT_UNBOUND` with a temporary
home and device root. Changes to checkout or Git metadata refuse publication.
The command writes one JSON object. Publish only on exit 0. Exit 20 refuses
saved state or an inconclusive check. Exit 30 means a prerequisite is
unavailable. Exit 40 means invalid arguments, manifest or UTF-8.
