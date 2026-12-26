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
IDs when starting the server. The default is off. For example, run
`FORGE_BINDING_PROJECTS=my-project forge serve start --data-dir /srv/forge-serve --port 8787`.
An unknown project stops startup. The server saves the setting in its
registry. Removing the variable does not turn it off. Local minting is
blocked even if the admin shell has no such variable. The server refuses
existing tokens without a recorded approval, including on sync connections.

The server checks the device key at issuance. Afterwards, anyone who
holds the token can use it. A copied token gives full access until it
expires or is revoked. Revoke exposed tokens before disabling approval,
since unexpired older tokens can work again.

This isn't safe on a server reachable from the internet, because requests
after issuance aren't checked against the device key. Keep the server on a
private network until every request is checked.

Someone with the admin token can fill all 16 waiting slots and temporarily block new devices.

Stop every server sharing the data directory before changing approval. To turn approval off, run
`forge serve binding disable --data-dir /srv/forge-serve --project my-project`
locally. Remove the project from `FORGE_BINDING_PROJECTS` before restarting.
Startup refuses a disabled project named in that variable. To enable it again, run
`forge serve binding enable --data-dir /srv/forge-serve --project my-project`.

Startup refuses an existing organisation directory without generation
tracking. There is no backfill. For selected projects use these commands
on the server, including for the first device.

```sh
forge serve device list --data-dir <dir> --project <id>
forge serve device approve --data-dir <dir> --project <id> --id <request-id>
forge serve device deny --data-dir <dir> --project <id> --id <request-id>
forge serve device revoke --data-dir <dir> --project <id> --id <token-id>
```

Check the session, agent, harness and lifetime before approval. All six
labels must use printable ASCII and are limited to 100 characters each.
Deny frees a slot immediately. Each project allows 16 starts per minute.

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
