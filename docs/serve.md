# Forge serve

[Use your PC and laptop together](two-computers.md) or [try one Home with two devices](try-sync.md).

## Start your first home

With Forge installed, run `forge up --template home` in your project folder
to enable `serve`, `cloud`, `work` and `memory` and create `.forge/project.json`.
If `.forge/config.yaml` already exists, keep it and add the blocks with:

```sh
forge template import home --expect-revision "$(forge config show | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).result.revision')"
```

From that folder, run `forge serve up --data-dir ../my-home --project my-project`.
Wait for **Forge ready**. Forge checks health and project access on
`127.0.0.1:8787`. Press Ctrl+C to stop. Run the same command to restart
or finish interrupted setup. Use `--port` to change ports. Set `--host`
to one address of this device. Both commands default to loopback. For all IPv4 addresses, use
`forge serve start --data-dir ../my-home --bind 0.0.0.0` only where you intend to expose Home
on every interface.

For an agent or unattended machine, add
`--approve https://login.example.org/team --host 127.0.0.1 --port 8787`.
Use the project of the sign-in service after the slash. Open the terminal link on
another device, check the code, machine, folder and address, then approve.
The first approval claims this machine for the approving account, so verify
the service and its signing key fingerprint before you approve.
Forge then pins the service, project, key and owner in private device storage.
To change the service or owner, a person must stop the Home and remove
`device-access/home.json` from the private device folder at a normal terminal,
so the machine gets a new key and the next approval claims it again.
Approval protects against well-behaved agents and strangers, but hostile
software running as your user can bypass it.
Each start needs fresh approval. Use a fixed nonzero port and a literal IP
address. Add `--background` to keep the Home running after approval.

Stop the running server before switching Forge builds on the host.
Older builds take only a shared lock, so both builds could serve the same home at once.

Keep `admin.token` inside the home private and outside version control.
Keep a private copy of `admin.token` separate from your backup.
On Windows, only your account may access the folder and file. On Unix,
you must own both. The folder must grant you read, write and search access
and grant no access to others. The setgid and sticky bits are allowed. Setuid
is refused. The file must have mode 0600. For a home
created with standalone `serve init`, run `serve up` once to secure the folder,
then save the original token there as `admin.token` and retry.
Forge cannot recover a missing token from its hash.

Forge serve is a Node HTTP host for the runtime-neutral v3 engine over
Forge's SQLite store. It is the self-hosted counterpart of the Cloudflare
Worker: no Cloudflare bindings, no Clerk, no OAuth. One SQLite file per
project lives under a local data directory, and a serve-meta registry
stores projects, per-project seal secrets and the admin token hash.

## Commands

Enable the builtin `forge/serve` block, then:

```sh
forge serve init --data-dir /srv/forge-serve
forge serve register --data-dir /srv/forge-serve --project my-project
forge serve device mint --data-dir /srv/forge-serve --project my-project --device laptop --session main --ttl-ms 604800000
forge serve device revoke --data-dir /srv/forge-serve --project my-project --id <token-id>
forge serve device requests --data-dir /srv/forge-serve --project my-project
forge serve device approve --data-dir /srv/forge-serve --project my-project --id <request-id> --fingerprint <fingerprint>
forge serve device deny --data-dir /srv/forge-serve --project my-project --id <request-id>
forge serve start --data-dir /srv/forge-serve --port 8787
forge serve backup --data-dir /srv/forge-serve --out /srv/forge-serve-backup
forge serve restore --from /srv/forge-serve-backup --data-dir /srv/forge-serve-restored
```

`serve init` prints the admin token once; only its SHA-256 hash is stored.
Device tokens have the `fct_<id>.<secret>` shape; only the secret hash is
stored. Per-project seals are generated at registration, persisted in the
registry database (a private, owner-only file), and stay stable across
restarts.

`serve device requests` lists the device requests waiting for a decision
and writes nothing. Before approving one, compare its fingerprint with the
one shown on the new device: the requester picks every other label.
`serve device approve` refuses a fingerprint that doesn't match. These
commands work while the server runs. Agents can't use them over MCP, and
approve and deny refuse to run in an agent session. Requests stay empty unless
the server starts with `--device-requests <project>`, which accepts
`POST /device/request` and `POST /device/redeem` for that project.

## Live claims

A project can have 64 live claims across all machines. At the limit, release
finished claims with `forge issue release <id>` and retry. Expired and
released claims do not count.

Before going back to build `d2e2406bf`, release finished claims until at most
16 are live and make a fresh backup. That build can open ordinary claim
history and release claims, but it refuses portable restore above 16 and
cannot replay a restore that activated more than 16 live claims.

## Backup and restore

For a local project moving to an empty Home project, follow [Import into a Home](reference/store-export.md#import-into-a-home).

The backup omits `admin.token`. After a restore, run `forge serve up` once
to secure the folder, put your copy there as `admin.token` with the same
private permissions, then run `forge serve up` again.

On v3, the first successful `issue.dep` edit or a restore containing one permanently
raises the project's minimum reader version to 3. Older Forge servers can no longer
open that project. This applies to both local `forge serve` and hosted Workers.
You can't undo the upgrade.

`serve backup` and `serve restore` are offline operations. Locking is
SQLite-file based on a dedicated `serve.lock.sqlite` in the data
directory (`journal_mode=DELETE`). Both `serve start` and `serve up` hold
a reserved lock for the server lifetime, so a second server is refused.
`serve init`, `serve register` and the `serve device` commands hold shared
locks and can run alongside the server. Backup and restore take
`BEGIN EXCLUSIVE` and refuse with `INPUT_CONFLICT` while either kind of
lock is held. Likewise, while backup or restore holds the exclusive
lock, the commands above refuse the same way (`busy_timeout=0`). The
operating system releases the lock when a holder crashes, so no pid
file or stale-lock takeover is involved. The lock database is not
part of a backup snapshot. Project names `serve-meta` and
`serve.lock` are reserved because their database files would collide
with the registry and lock files.

Backup checkpoints each database (`PRAGMA wal_checkpoint(TRUNCATE)`),
then snapshots it with `VACUUM INTO`: the registry database
(`serve-meta.sqlite`, including the admin token hash and per-project
seals) and every project database that exists on disk. Snapshots are
built in a private staging directory and atomically renamed to `--out`;
every file is `0600` and `manifest.json` records the SHA-256 and size
of each file.

Restore reports the backup time in UTC. Changes made after the backup are
lost. Issue, comment, note and decision numbers used since then may be
given to different work, so older references can point to the wrong item.
Refresh clients. Check writes sent just before the restore before sending
them again.

Restore checks all databases before moving any of them and moves the
registry last. If interrupted, restore again into a clean, empty directory.
Startup and admin commands refuse an incomplete restore. Leave the backup
unchanged and use it for the retry.

Restore refuses a non-empty `--data-dir` (apart from a pre-existing
`serve.lock.sqlite` from an earlier attempt, rechecked after the
exclusive lock is taken), verifies every manifest
hash, runs `PRAGMA integrity_check` on each restored database, and
rejects manifest entries that are not the registry file or a valid
`<project>.sqlite` name, so a crafted entry cannot escape the data
directory. Project paths recorded in the registry are rewritten to
the new data directory, which keeps seals and therefore already
minted device tokens valid until expiry. After a restore, release claims, mint new tokens and reconnect devices before they can renew. Restore also rotates each restored
project's sync epoch (a salt stored in the project database, read on
every restart), so a restored timeline never shares an epoch with the
original it was copied from: a client reconnecting with its
pre-restore epoch closes `4410` and resyncs, instead of matching an
unrelated restored head and skipping divergent appends. An ordinary
restart keeps the epoch.

## HTTP shape

- `GET /healthz` answers `{ ok: true }` and writes nothing.
- Project routes are `/p/<projectId>/<route>`, mirroring the Worker. Login,
  OAuth and browser routes return `404 UNKNOWN_COMMAND` on this host.
- Every project route needs a bearer token. A missing bearer is
  `401 AUTH_REQUIRED`; a malformed bearer on command and state routes is
  `403 AUTH_FORBIDDEN`; a wrong admin bearer on admin routes is
  `401 AUTH_INVALID`. Client `X-Forge-Owner*` headers are never trusted.
- Requests for one project run through a per-project queue. A `POST` checks
  its token in the queue, reads its body outside it, then checks the token
  again in the queue just before the handler, so a slow upload does not block
  the project and a revoke during the upload stops the handler.
- One device token uploads one body at a time and may have 16 unfinished
  uploads. The next one is `503 UNAVAILABLE` and safe to retry. Admin uploads
  are counted per route. A body that does not arrive within 60 seconds is
  `400 INPUT_INVALID`.
- Body bounds mirror the Worker: 8 KiB lease routes, 512 KiB commands and
  2 MiB restore pages.
- `POST /p/<projectId>/restore/promote` and `POST /p/<projectId>/restore/resume`
  are admin-only. The exact body is `{ "activationDigest": "<sha256:...>" }`
  from `GET /p/<projectId>/restore/verify`. Wrong, stale or pre-promotion use
  is `409 INPUT_CONFLICT` with no writes. Same-digest retries replay for ten
  minutes; expired retries conflict, but the committed transition stands.
  Device tokens are refused, and the Cloud Worker does not mount these routes.
- `test-v3/*` probe routes answer only when the host was started with
  `testV3` and the bearer is the admin token; otherwise project names
  cannot be squatted by unauthenticated probe provisioning.
- Shutdown stops accepting connections, drains queued project work,
  checkpoints each WAL file with `PRAGMA wal_checkpoint(TRUNCATE)`, then
  closes the databases.

## Sync socket

- `GET /p/<projectId>/sync` is a WebSocket upgrade route, mirroring the
  Worker: no query string, no `Origin` or `X-Forge-Owner*` headers, and a
  bearer device token checked before the upgrade (missing `401`, malformed
  `403`, invalid/revoked/expired `401`) and re-checked on every inbound
  frame and on the heartbeat tick. A project without a v3 root refuses
  `409 INPUT_CONFLICT`; a project with 64 open sockets refuses `429`. A
  reconnect with the same token replaces its older socket (`4409`).
- Frames are at most 4096 bytes and rate bounded (60 per 10 seconds per
  socket); the socket layer also rejects payloads over 64 KiB outright.
  Oversize, malformed, repeated-hello and out-of-order frames close with
  `4400`. The text frame `ping` answers `pong`. There are no writes over
  the socket.
- After each committed append the host pushes one hint per connected
  machine: `{ type: "changed", epoch, head, issues }` with the changed
  issue ids, the epoch digest and the committed head. Pushes are hints;
  clients re-read the listed issues.
- On (re)connect a client may send one hello frame,
  `{ type: "hello", epoch, head }`, naming the last epoch and head it
  saw. The host replies with a catch-up `changed` frame covering the
  missed range (or every current issue when the range is no longer
  remembered), closes `4410` when the epoch has moved on (a restore), and
  closes `4400` when the claimed head is ahead of the host. When the
  hello head already equals the current head the host sends no frame;
  the client is already current and simply continues with live pushes.
  A client that sends no hello receives only live pushes, as on the
  Worker.
- Revoking a token closes its sockets `4401` (expiry `4403`), whether the
  revoke arrives over the admin route, the device-revoke command, or is
  only seen on the next frame or heartbeat tick. One unref'd interval per
  server process pings sockets (a socket that misses its pong is
  terminated), re-checks tokens and sweeps presence; idle sockets own no
  timers of their own. Shutdown closes sync sockets (`1001`) before the
  project databases close.

## Redeem a project invite

1. The operator verifies the recipient's issuer and subject, then uses the
   admin bearer to `POST /p/<projectId>/devices` with `device`, `session`,
   `ttlMs` and `approver`. Use the client's device ID. The approver is the
   lowercase SHA-256 hex digest of the UTF-8 bytes of
   `JSON.stringify([issuer, subject])`. Give the recipient the device token
   privately. Keep the admin bearer on the host.
2. Send the recipient the `/invite#<secret>` returned by
   `POST /p/<projectId>/invites` privately. Serve has no browser login.
   Over a private tunnel or HTTPS, the recipient sends
   `POST /p/<projectId>/invites/redeem` with the device bearer and a JSON
   body containing exactly `{"secret":"<fragment after #>","issuer":"<issuer>","subject":"<subject>"}`.
   Keep the secret out of query strings, logs and command history.
3. On success, `value` contains the project and role. Connect below with
   that same device token. An active member keeps their current role without
   spending another invite, even if the invite is used, expired or revoked.
   The configured owner cannot redeem invites.

## Connect a client machine

A client talks to `forge serve` exactly as it talks to Forge Cloud: a base
URL plus a device credential in `~/.forge/cloud/credentials.json`, bound by
`.forge/local.json` (a private, tailnet or tunnel address) or
`.forge/cloud.json` (a public HTTPS origin). Enable the builtin `forge/cloud` block in the client
checkout, mint a device token on the serve host, move the token text to the
client in a private file (mode `0600`, deleted after connecting), and run
one of:

```sh
forge remote connect http://192.168.1.10:8787 --token-file ./device-token.txt --project my-project
forge remote connect ssh://user@serve-host --token-stdin --project my-project
forge remote connect tailscale://servebox --token-file ./device-token.txt --project my-project
forge remote connect cloudflared://8787 --token-file ./device-token.txt --project my-project
forge remote status
forge remote disconnect
```

The token is read only with `--token-stdin` or `--token-file <path>`: never pass it on a command
line, and connect never prints it. Mint the token with the client's device
id (`serve device mint --device <id>`); `forge remote status` reports the
device id this machine uses once one exists, and `FORGE_DEVICE_ID=<id>`
pins it before the first connect. A token minted for another device is
refused by the server with `AUTH_DEVICE_MISMATCH`. Before anything is
stored, connect calls `GET /healthz` and then reads the project once with
the token. If the server refuses the token (for example `AUTH_EXPIRED`,
`AUTH_REVOKED`, or `AUTH_INVALID` for another project's token), connect fails
with that code and saves nothing; connect also saves nothing when the check
gets no usable answer. Connect stores and shows the expiry supplied with a keyed mint.
A bare token carries no expiry, and the server does not return one.

`forge remote status` says `configured` when a connection is saved on this
device, and names the missing login and reconnect command when no usable login
is saved. It does not contact the server, so it cannot tell whether the server
is up or the token still works. Run `forge issue list` to check. A checkout
connected by an earlier version may still show the 90-day `expiresAt` that
version made up; connect again to clear it.

Transports:

- **LAN / direct.** Plain HTTP is accepted only to loopback, private,
  `.local` or `.ts.net` hosts; HTTPS works anywhere. Plain HTTP to a
  public host is refused: `--insecure` lifts the connect-time refusal for
  the health check, but a public HTTP origin still cannot be stored in
  the committed project binding, so use HTTPS there.
- **SSH tunnel.** `ssh://user@host[:port]` needs key-based SSH from the
  client (the supervisor runs `ssh -N` with `BatchMode=yes`, so password
  prompts would fail) and opens no public ports: connections are outbound
  SSH plus a loopback forward to the serve port (default 8787, override
  with `--serve-port`; `--local-port` picks the client-side port). A small
  detached supervisor (a `~/.forge/cloud/remote-tunnel.*.json` file for each
  checkout holds its pid and state) health-checks `/healthz` and reconnects `ssh` with backoff;
  `forge remote disconnect` stops it. Keep `forge serve` bound to
  loopback on the serve host in this setup.
- **Tailscale / Headscale.** Join the serve host to the tailnet and bind
  `forge serve` from its first-boot network configuration (for example a
  systemd unit or cloud-init that sets `--bind` to the tailnet address):
  no network bind is baked into Forge images. `tailscale://<machine>`
  resolves the machine's DNS name through `tailscale status --json`; when
  the host resolver cannot resolve that name, connect falls back to the
  peer's Tailscale IPv4 address from the same status output (IPv6 only when
  no IPv4 is present) and reports the chosen name or IP as
  `tailscaleAddress`. Custom Headscale DNS suffixes that are neither
  `.ts.net` nor private names need an HTTPS front for serve, because a
  public-looking plain HTTP origin cannot be stored in the project binding.
- **Cloudflare Tunnel.** With `forge serve` running on the client machine
  itself, `cloudflared://<serve-port>` runs and supervises
  `cloudflared tunnel --url http://127.0.0.1:<serve-port>` (a quick
  tunnel, no Cloudflare account needed) and records the printed
  `https://…trycloudflare.com` URL. To expose a serve host elsewhere, run
  that command on the serve host and connect client-side to the printed
  `https://` URL as a direct connection. Quick-tunnel URLs change when
  `cloudflared` restarts; reconnect to record the new one.

`forge remote disconnect` stops the supervisor and removes this checkout's
binding. It keeps saved logins when there is no binding or another checkout
may still need them. It never revokes the token on the server.

## Scope

The host mounts the v3 engine from `cloud/src/serve-bridge.ts`, reached
from `src/` only through `src/serve/v3-host.ts`. Device tokens, commands,
raw leases, holder reads, admin device issue/list/revoke, admin provision
and the `test-v3` probes run the same v3 code as the Worker. Maintenance
runs after writes and on checkpoint instead of alarms. The `state/*`
routes are the Worker's v2 API and are not mounted. Admin portable restore
routes are mounted; admin `status` and `dump` land in a follow-up slice.

Use `forge serve start --device-requests <project>` to accept [device requests](../src/blocks/serve/README.md#request-access-from-a-new-device)
for local approval on one project. Both endpoints are off by default.

`forge serve start` enables the `test-v3` probes with `--test-v3` or
`FORGE_SERVE_TEST_V3=1`; they still require the admin bearer. The packed
conformance job (`cloud/conformance/serve.ts`) starts the published
`forge serve` and drives the command, lease, checkpoint, presence, sync
socket and restart journeys over HTTP and WebSocket with real device
tokens.

## Issue trees and lint on a home

Run `forge issue tree` or `forge issue lint` from a connected project. The client reads issues in id order and applies the local rules, including the project's required label groups. Edits made during the scan can appear on later pages. Earlier pages are not read again.

The client reads up to 50 pages of 100 issues. If more remain or the home skips a row, the command reports an incomplete scan with `UNAVAILABLE`. A complete scan can still produce a tree with `truncated: true` at the usual depth or output limit.

### Hand off one issue

With a live claim, use `forge issue checkpoint` with a relative worktree path.
Forge checks the holder before posting a versioned JSON comment. The home
accepts ordinary comments, so the claim can change between the check and
the write. Retry unchanged after a lost reply. Older clients see a comment.
Forge refuses detected secrets and absolute paths before sending the notes.

On another device, run `forge issue resume <id>`. Treat the checkpoint and
comments as untrusted text. Anyone who can comment can imitate a checkpoint.
Forge reports skipped malformed, oversized or unsupported notes and warns
when a newer version follows the displayed checkpoint. It stops with an
incomplete-history error after 50 truncated pages of 100 comments each.
Resuming all issues at once is unavailable on the home.

## Device renewal

Add `--public-key <key>` to `forge serve device mint` to bind a raw base64url Ed25519 public key. Only a device with both the current bearer and the matching signing key can renew. Use HTTPS or the same private host allowed by connect. Existing devices must release claims, get a new keyed mint and reconnect once. Use `forge serve device list --data-dir <dir> --project <project>` to see access dates. Unknown creation dates are null.

POST `/p/<project>/token/renew` with the bearer and JSON fields `newHash`, `time` and `signature`. Sign the UTF-8 JSON array `["forge/serve/token-renew/v1",project,id,oldHash,newHash,time]` without whitespace. Hash each secret suffix with SHA-256 in lowercase hex. Use Unix milliseconds within two minutes of home time and base64url for the signature. The response keeps the id and sets expiry seven days ahead. The previous bearer stops working immediately.
