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
```

`serve init` prints the admin token once; only its SHA-256 hash is stored.
Device tokens have the `fct_<id>.<secret>` shape; only the secret hash is
stored. Per-project seals are generated at registration, persisted in the
registry database (a private, owner-only file), and stay stable across
restarts.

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

## Scope

The host mounts the v3 engine from `cloud/src/serve-bridge.ts`, reached
from `src/` only through `src/serve/v3-host.ts`. Device tokens, commands,
raw leases, holder reads, admin device issue/list/revoke, admin provision
and the `test-v3` probes run the same v3 code as the Worker. There is no
WebSocket sync route yet; maintenance runs after writes and on checkpoint
instead of alarms. The `state/*` routes are the Worker's v2 API and are
not mounted. Admin `status`, `dump`, `export` and `restore`, and
`serve backup`, land in a follow-up slice.

`forge serve start` enables the `test-v3` probes with `--test-v3` or
`FORGE_SERVE_TEST_V3=1`; they still require the admin bearer. The packed
conformance job (`cloud/conformance/serve.ts`) starts the published
`forge serve` and drives the command, lease, checkpoint, presence and
restart journeys over HTTP with real device tokens.
