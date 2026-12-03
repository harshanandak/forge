# Forge sandbox seal

Image publication stays gated until all seal checks and the launcher probe are
wired together and have landed. Then run
`node sandbox/forge-sandbox.mjs seal --manifest /etc/forge-sandbox/manifest.json`
immediately before publishing a Linux image or checkpoint.

Use the [manifest schema](manifest.schema.json) for
`/etc/forge-sandbox/manifest.json`. The file must be regular, valid UTF-8, and
writable only by its owner.

The state scan refuses saved approvals, runtime files, identity variables and
relocated Forge or GitHub CLI configuration. An empty identity environment
variable is treated as absent. Findings omit absolute roots and credential
values.

The invoking and manifest users' homes may contain only regular shell
skeleton files: `.bashrc`, `.bash_logout`, `.profile`, and `.zshrc`. The
manifest user's home comes from `getent passwd` on a fixed system PATH.
Use a checkout path outside the homes when cloning during the image build.

Git inspection validates canonical checkout metadata and allows only basic
clone settings and credential-free GitHub origins. It checks the common config,
the selected worktree and siblings without following Git config includes.

For a present checkout, the first configured launcher must return
`ACCOUNT_UNBOUND` from `accounts check --json` with a temporary home and device
root. Changes to checkout or Git metadata during the check refuse publication.
The command writes one JSON object. Publish only on exit 0. Exit 20 refuses
saved state or an inconclusive check. Exit 30 means a prerequisite is
unavailable. Exit 40 means invalid arguments, manifest or UTF-8.
