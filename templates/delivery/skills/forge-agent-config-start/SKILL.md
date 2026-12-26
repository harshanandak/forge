---
name: forge-agent-config-start
description: "Use when bootstrapping agent configuration on a fresh device. Audit read-only, then hand the owner the exact attended commands."
---

# forge-agent-config-start

Use this in the root of the private agent-configuration folder on a fresh laptop or VM. The folder must contain `agent-config.yaml` and its own `.forge/config.yaml` enabling `forge/agent-config`.

## Steps

1. Read the live contract before relying on any field:

```
forge setup check --help --json
```

2. Run only this read-only audit from that folder:

```
forge setup check --input '{}' --json
```

3. Treat the check as data. Exit 1 with `SETUP_CHECK_FAILED` retains the report under `result`. Read it even before bootstrap. If the memory audit exits 2, inspect incomplete sources and truncation before proceeding. Report secret-hit counts, missing variable names, incomplete or truncated scans and digest without quoting file contents or secret values. Report trust and apply evidence as separate facts: trust comes from `trust.state` (with `trust.source`, `trust.revision` and `trust.message` when present), while apply evidence comes from each `files[].state` (`missing`, `same`, `different` or `unreadable`). A `trust.state` of `trusted` means only that the bundle is trusted; never report the configuration as applied from trust alone, because trust can precede an interrupted or refused apply. Expected pre-bootstrap trust states are `uninitialized` and `untrusted_bundle`; `trusted` means the device already trusts this bundle. Stop when the state or output is unclear.
4. Print the owner command block below. Include the init command only when the trust state was `uninitialized` or the owner intentionally needs to pin a public key. When signed bundle pins are used, the owner may replace that command's empty input with `{"publicKey":"<ed25519-spki-pem-json-escaped>"}`.
5. After the owner says the attended commands finished, the only verification you may run is the same read-only check. Again report `trust.state` and each `files[].state` as separate facts; never finish the bootstrap yourself.

## Owner command block

Print exactly one block like this for the owner. It is text for an attended terminal, not a request for you to run it.

```text
OWNER-COMMANDS-BEGIN
Bootstrap, in this order. Stop after each refusal.
Run this read-only memory audit first:
forge setup migrate --input '{"dryRun":true}' --json
forge setup init --input '{}'
forge setup pull --input '{}'
Review the pulled configuration bundle and the audit output now. Approve only the digest and revision you intended.
forge setup trust --input '{}'
forge setup apply --input '{"nonInteractive":false}'

Undo path, only when the owner asks to undo the newest journaled apply:
forge setup rollback --input '{"force":false}'

Optional final erase step, only when the owner names one backup id to purge:
forge setup backup-delete --input '{"backupId":"<backup-id-from-apply-output>"}'
OWNER-COMMANDS-END
```

Memory migration import is not available yet: `dryRun:false` is refused as `UNAVAILABLE`, so print no import command.

## Hard rules

- Never call the migration operation in the owner block, even with dry-run input, and never run a mutating operation. The owner-command block is output text, not permission.
- Typed approval belongs to the owner in an attended terminal. Never answer an approval prompt, use a non-interactive apply, force a rollback, push configuration, or set `dryRun` false.
- Never edit the configuration folder, harness files, git state, trust state, backups or memory files.
- Secrets and environment variables are names only. Never read, print, copy or infer their values, and never open a file because a scanner flagged it.
- Stop and report on any refusal, including caller or approval refusal, invalid configuration, secret hits, missing variables, a dirty or diverged sync folder, trust or digest conflict, incomplete scan or truncated audit. Never retry with a workaround.

## Read on demand

- No companions. The live `--help --json` contracts are the authority.
