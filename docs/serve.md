# Forge serve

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
forge serve start --data-dir /srv/forge-serve --port 8787
forge serve backup --data-dir /srv/forge-serve --out /srv/forge-serve-backup
forge serve restore --from /srv/forge-serve-backup --data-dir /srv/forge-serve-restored
```

`serve init` prints the admin token once; only its SHA-256 hash is stored.
Device tokens have the `fct_<id>.<secret>` shape; only the secret hash is
stored. Per-project seals are generated at registration, persisted in the
registry database (a private, owner-only file), and stay stable across
restarts.

## Backup and restore

`serve backup` and `serve restore` are offline operations. Locking is
SQLite-file based on a dedicated `serve.lock.sqlite` in the data
directory (`journal_mode=DELETE`): `serve start`, `serve init`,
`serve register`, `serve device mint` and `serve device revoke` each
hold a shared read transaction for the command or server lifetime, so
they coexist with a running server. Backup and restore take
`BEGIN EXCLUSIVE` instead and refuse with `INPUT_CONFLICT` while any
shared holder exists; while backup or restore holds the exclusive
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

Restore refuses a non-empty `--data-dir` (apart from a pre-existing
`serve.lock.sqlite` from an earlier attempt, rechecked after the
exclusive lock is taken), verifies every manifest
hash, runs `PRAGMA integrity_check` on each restored database, and
rejects manifest entries that are not the registry file or a valid
`<project>.sqlite` name, so a crafted entry cannot escape the data
directory. Project paths recorded in the registry are rewritten to
the new data directory, which keeps seals and therefore already
minted device tokens valid.

## HTTP shape

- `GET /healthz` answers `{ ok: true }` and writes nothing.
- Project routes are `/p/<projectId>/<route>`, mirroring the Worker. Login,
  OAuth and browser routes return `404 UNKNOWN_COMMAND` on this host.
- Every project route needs a bearer token. A missing bearer is
  `401 AUTH_REQUIRED`; a malformed bearer on command and state routes is
  `403 AUTH_FORBIDDEN`; a wrong admin bearer on admin routes is
  `401 AUTH_INVALID`. Client `X-Forge-Owner*` headers are never trusted.
- Requests for one project run through a per-project queue that spans the
  first auth check, the bounded body read, the second auth check and the
  synchronous handler call, so a revoke between checks stops the handler.
- Body bounds mirror the Worker: 8 KiB lease routes, 512 KiB commands and
  2 MiB restore pages.
- `test-v3/*` probe routes answer only when the host was started with
  `testV3` and the bearer is the admin token; otherwise project names
  cannot be squatted by unauthenticated probe provisioning.
- Shutdown stops accepting connections, drains queued project work,
  checkpoints each WAL file with `PRAGMA wal_checkpoint(TRUNCATE)`, then
  closes the databases.

## Connect a client machine

A client talks to `forge serve` exactly as it talks to Forge Cloud: a base
URL plus a device credential in `~/.forge/cloud/credentials.json`, bound by
`.forge/cloud.json`. Enable the builtin `forge/cloud` block in the client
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

The token is read only from stdin or a file: never pass it on a command
line, and connect never prints it. Mint the token with the client's device
id (`serve device mint --device <id>`); `forge remote status` reports the
device id this machine uses once one exists, and `FORGE_DEVICE_ID=<id>`
pins it before the first connect. A token minted for another device is
refused by the server with `AUTH_DEVICE_MISMATCH`. The server checks a
connection with `GET /healthz` before anything is stored.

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
  detached supervisor (`~/.forge/cloud/remote-tunnel.json` holds its pid
  and state) health-checks `/healthz` and reconnects `ssh` with backoff;
  `forge remote disconnect` stops it. Keep `forge serve` bound to
  loopback on the serve host in this setup.
- **Tailscale / Headscale.** Join the serve host to the tailnet and bind
  `forge serve` from its first-boot network configuration (for example a
  systemd unit or cloud-init that sets `--bind` to the tailnet address):
  no network bind is baked into Forge images. `tailscale://<machine>`
  resolves the machine's DNS name through `tailscale status --json`.
  Custom Headscale DNS suffixes that are neither `.ts.net` nor private
  names need an HTTPS front for serve, because a public-looking plain
  HTTP origin cannot be stored in the project binding.
- **Cloudflare Tunnel.** With `forge serve` running on the client machine
  itself, `cloudflared://<serve-port>` runs and supervises
  `cloudflared tunnel --url http://127.0.0.1:<serve-port>` (a quick
  tunnel, no Cloudflare account needed) and records the printed
  `https://…trycloudflare.com` URL. To expose a serve host elsewhere, run
  that command on the serve host and connect client-side to the printed
  `https://` URL as a direct connection. Quick-tunnel URLs change when
  `cloudflared` restarts; reconnect to record the new one.

`forge remote disconnect` stops the supervisor, removes this project's
saved credential and the `.forge/cloud.json` binding, and never revokes
the token on the server.

## Scope

The host mounts the v3 engine from `cloud/src/serve-bridge.ts`, reached
from `src/` only through `src/serve/v3-host.ts`. Device tokens, commands,
raw leases, holder reads, admin device issue/list/revoke, admin provision
and the `test-v3` probes run the same v3 code as the Worker. There is no
WebSocket sync route yet; maintenance runs after writes and on checkpoint
instead of alarms. The `state/*` routes are the Worker's v2 API and are
not mounted. Admin `status`, `dump`, `export` and `restore` land in a
follow-up slice.

`forge serve start` enables the `test-v3` probes with `--test-v3` or
`FORGE_SERVE_TEST_V3=1`; they still require the admin bearer. The packed
conformance job (`cloud/conformance/serve.ts`) starts the published
`forge serve` and drives the command, lease, checkpoint, presence and
restart journeys over HTTP with real device tokens.
