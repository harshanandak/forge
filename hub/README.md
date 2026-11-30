# Forge Hub

## Connect a client

The [client guide](docs/clients.md) covers Claude Code SessionStart and
PreToolUse, MCP setup for Codex and OpenCode, CLI messages and session recovery.

## Running the service

`forge-hub serve` runs the hub until it receives SIGTERM or SIGINT, then exits
with code 0. The service supports the Slack and off chat adapters; it refuses a
Telegram selection before opening any resource.

Startup reserves worker ownership, starts chat, reconciles pending effects and
only then listens. `GET <basePath>/healthz` answers 200 once the listener is up.
Shutdown stops accepting connections, aborts pending requests and waits for
each request and stream cancel to finish, then closes the remote handler, the
core and the database. Further signals are ignored until the database closes,
and a stop during startup skips listening. A failed start (an occupied port, a
rejected chat start or a failed reconciliation) or a server error runs the same
cleanup, prints `could not run hub service` and exits 1.

The server parses at most 1,000 header fields per request. The limit is fixed
before the listener starts and cannot be changed afterwards, so the Host check
always sees the same cutoff as the parser.

## T3 final replies

Set `t3.urlEnv` and `t3.tokenEnv` to environment variable names. Use a bearer
credential with `orchestration:read` and a `wss://` URL, or `ws://` on loopback.
Call `hello` with the configured doorbell front `threadId` and its `projectId`
when the session has no hook binding. The reader posts final replies to Slack
and stops when the socket closes or T3 cannot replay the saved position.

The hub and T3 must share a clock (same machine, or both NTP-synced); a hub clock ahead of T3 can drop a reply as no_origin.

The transcript stream is **unproven against a live T3 build**. The synthetic
fixture uses protocol 2 shapes from pinned T3 source (`e70368d5`).

## Recovering inbox items after a legacy project bind

If a session was bound to the wrong project before project checks were added,
resume that session with `hello` and then open an inbox in the item's original
project. The hub returns queued items and non-chat deliveries to their original
queue when the old session has no retained reply obligation or unresolved post.

For prior chat deliveries or sessions with retained reply work, preserve the
original rows. An operator can recover the original session binding while the
hub is offline. Take a verified database backup, reconcile any unresolved chat
posts, and confirm that the session has no attached work in other projects and
that its owner still belongs to the original project. Correct the session's
project without changing any item, delivery or reply obligation.

## Slack message approval

The Hub holds cross-person messages from people, agents, and CLI for a decision
in the recipient's private Slack DM. Holds expire after 24 hours. A plain DM
explains the hold when buttons are unavailable. Upgrades preserve queued and
unacknowledged messages. Edits require fresh approval and get a new receipt
after prior delivery. Slack deletes withdraw pending holds. Telegram does not
route these messages to agents, and its ordinary bot API supplies no delete events.

A send into a shared conversation is posted there as the sender's own message; the recipient's agents see it only after the owner approves.

## Windows data directory

Use `%USERPROFILE%\.forge-hub\data` under the Windows account that runs the
hub. Expand `%USERPROFILE%` to the account's profile path before writing the
absolute path into `dataDir` in the hub configuration. The data directory
must have an owner-only DACL, and the hub checks the full path up to the volume
root for reparse points, untrusted owners, and grants that allow replacement.
