# Forge serve

`forge serve` runs a Node HTTP host for registered projects from a local
data directory. Enable the builtin `forge/serve` block, then:

- `forge serve init --data-dir <dir>` creates the registry and prints the
  admin token once.
- `forge serve register --data-dir <dir> --project <id>` registers a project.
- `forge serve device policy --data-dir <dir> --mode on` requires a separate
  approval for each token. Stop the server first. Older builds will refuse the
  folder permanently. Use `--mode off` to allow earlier unapproved tokens again.
- `forge serve device mint --data-dir <dir> --project <id> --device <name> --session <name> --ttl-ms <ms>`
  issues a device token.
- `forge serve device revoke --data-dir <dir> --project <id> --id <token-id>`
  revokes one.
- `forge serve device requests --data-dir <dir> --project <id>` lists the
  device requests waiting for a decision; it writes nothing.
- `forge serve device approve --data-dir <dir> --project <id> --id <request-id> --fingerprint <fingerprint>`
  approves one. Compare the fingerprint with the one shown on the new device.
- `forge serve device deny --data-dir <dir> --project <id> --id <request-id>`
  denies one.
- `forge serve start --data-dir <dir> --port <port>` serves until interrupted.
- `forge serve backup --data-dir <dir> --out <dir>` snapshots the registry and
  project databases with a SHA-256 manifest; offline only.
- `forge serve restore --from <dir> --data-dir <dir>` restores a verified
  backup into an empty data directory; offline only.

## Request access from a new device

Start with `--device-requests <project>` to accept requests for one registered
project. Omit the flag to disable both endpoints. With the default policy, existing tokens and local
minting keep working. A copied token gives full access. This server is not
yet safe to expose to the internet. Use a trusted private network or a loopback tunnel.
Direct HTTP requires private or loopback peers and a private Host. Browser
requests with an Origin header are refused.

Send JSON by POST with Content-Type `application/json` and at most 8192 bytes.

1. Send `publicKey` (raw Ed25519 key in unpadded base64url), `device`, `name`,
   `requester`, `session`, `ttlMs` and optional `agent` and `harness` to
   `/device/request`. The response contains `id`, `expiresAt` (Unix milliseconds)
   and `fingerprint` (lowercase SHA-256 hex of the raw key). Up to 16 requests
   can wait for ten minutes each.
2. Compare the fingerprint with the one listed on the server over a trusted
   channel. Approve the matching request locally.
3. Send `id`, `publicKey` and `signature` to `/device/redeem`. Sign the UTF-8
   bytes of `JSON.stringify(["forge/serve/device-login/v1", project, id, publicKey])`
   with the matching private key. Encode the signature as unpadded base64url.
   Save the returned `token` securely. It is issued only once.

Refusals give the same response as an unknown route.

Restore reports the backup time in UTC. Changes made after the backup are
lost. Issue, comment, note and decision numbers used since then may be
given to different work, so older references can point to the wrong item.
Refresh clients. Check writes sent just before the restore before sending
them again.

Restore checks all databases before moving any of them and moves the
registry last. If interrupted, restore again into a clean, empty directory.
Startup and admin commands refuse an incomplete restore. Leave the backup
unchanged and use it for the retry.

The host mounts the v3 engine: health check, per-project queues, admin
and device bearer auth, body bounds, graceful shutdown, typed commands,
raw leases and admin device management.
