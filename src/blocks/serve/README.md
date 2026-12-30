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

Run `forge serve up` or `forge serve start` with `--device-requests <project>` for one registered
project. Omit the flag to disable both endpoints. Existing tokens and local
minting keep working. Use a trusted private network or a loopback tunnel.
Direct HTTP requires private or loopback peers and a private Host. Browser
requests with an Origin header are refused.

On the other device, run `forge mesh key --name tablet` once, then
`forge remote connect http://192.168.1.10:8787 --project my-project --request`
with your Home address and project. Compare fingerprints before approving on Home.
Denial looks like a pending request until the ten-minute window ends.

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
   For renewable access include `renewable: true` and sign with the domain
   `forge/serve/device-login-renewable/v1` instead. The reply also includes
   `expiresAt` in ISO format.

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
