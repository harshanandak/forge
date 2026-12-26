# Forge serve

`forge serve` runs a Node HTTP host for registered projects from a local
data directory. Enable the builtin `forge/serve` block, then:

- `forge serve init --data-dir <dir>` creates the registry and prints the
  admin token once.
- `forge serve register --data-dir <dir> --project <id>` registers a project.
- `forge serve device mint --data-dir <dir> --project <id> --device <name> --session <name> --ttl-ms <ms>`
  issues a device token.
- `forge serve device revoke --data-dir <dir> --project <id> --id <token-id>`
  revokes one.
- `forge serve start --data-dir <dir> --port <port>` serves until interrupted.
- `forge serve backup --data-dir <dir> --out <dir>` snapshots the registry and
  project databases with a SHA-256 manifest; offline only.
- `forge serve restore --from <dir> --data-dir <dir>` restores a verified
  backup into an empty data directory; offline only.

The host mounts the v3 engine: health check, per-project queues, admin
and device bearer auth, body bounds, graceful shutdown, typed commands,
raw leases and admin device management.

## Local device approval

Set `FORGE_BINDING_PROJECTS` to a comma-separated list of registered project
ids in the server and administration environments. The default is off.
Startup refuses an existing organisation directory without generation
tracking. There is no backfill. For selected projects use these commands
on the server, including for the first device.

```sh
forge serve device list --data-dir <dir> --project <id>
forge serve device approve --data-dir <dir> --project <id> --id <request-id>
forge serve device revoke --data-dir <dir> --project <id> --id <token-id>
```

Compare the device id and SHA-256 fingerprint of its raw Ed25519 public
key through a trusted channel. Name and requester are unverified labels.
Approval prints the pending details before recording the exact request.
The local-server-command record means someone or something with access
to the server account ran the command. It does not identify a person.

An admin-authenticated POST to `/p/<id>/devices` includes `device`, `session`,
`ttlMs`, and `publicKey` (the unpadded base64url Ed25519 public key).
Optional `name` and `requester` describe the request. A 403 with a
`deviceCode` starts a 15-minute request. Keep that code private. At most
16 pending or approved requests can be live per project. After local
approval repeat the same fields with `deviceCode` and `signature`, the
unpadded base64url Ed25519 signature over the UTF-8 string
`forge/serve/device/v1:` followed immediately by the code.
Only one redemption succeeds. A changed key requires a new request.
The existing revoke command marks the issued token revoked. Sync checks
that same record on incoming frames and heartbeats.
