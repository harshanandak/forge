# Forge sandbox seal

Image publication stays gated until all seal checks and the launcher probe are
wired together. This slice provides manifest validation.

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
