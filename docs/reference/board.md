# Forge Board backend

Vercel Board tasks do not sync with issues in Forge. The issue in Forge
is the authority for claims, checks and merges. Use Board for a separate task list.
Forge has no block that imports Board tasks or shares claims with Board.
The existing `forge/board` block serves HTTP requests.

## Using Vercel Board alongside Forge

Run these commands against a Board that supports tasks. The Forge
listener below does not support this workflow. These examples use
`@vercel/board` 0.87.1. Replace `812` with the task ID from the list.

```sh
vb tasks create work "fix CVE-123 in acme/web" --label step=fix
vb tasks work/ --state ready --label step=fix
vb tasks claim 812
vb tasks renew 812 --lease 5m
vb tasks complete 812 "fixed in a1b2c3, tests pass"
```

An agent must keep its claim token and renew before the lease ends.
If Board refuses a renewal, stop work. Complete the task only while
the claim is valid. Replace the example completion message with your result.

In [PR #2186](https://github.com/harshanandak/forge/pull/2186),
`test/assembly/board/board-claims.integration.test.ts` raced two agents
on 25 local SQLite tasks. Each race had one winner. After expiry, Board
refused the old holder's attempts to renew, complete, fail or release
the task. A new process reopened the same folder and found both surviving
claims still held. These results apply only to the local backend in
`@vercel/board` 0.87.1.

## Serving the Forge backend

`forge board serve` starts a self-hostable, Vercel Board-compatible HTTP
backend for the current Forge project. Forge stays the single authority for
the project: the listener reads and writes Board state, but owner approvals
and merge receipts never move to Board. `POST /tasks/:id/complete` always
answers `403 forge_authority_required` and tells the caller to use Forge
instead.

The served surface is the merged code in `src/assembly/board/*.ts`, the
`forge board serve` command, and the `board-http` adapter. Board protocol
details (SDK, CLI, conformance runner) come from the pinned
`@vercel/board 0.64.0` test-only dependency.

## Starting it

Enable the block in `.forge/config.yaml`, then run the foreground command:

```yaml
blocks:
  board:
    source:
      builtin: forge/board
```

```sh
export FORGE_BOARD_TOKEN=<bearer>
forge board serve --port 0 --token-env FORGE_BOARD_TOKEN
```

The command exits with `INPUT_INVALID` when the variable is unset or does
not hold a valid bearer.

| Flag           | Default             | What it does                                                                                                                                      |
| -------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--port`       | `0`                 | TCP port; `0` selects an available port. Range 0-65535.                                                                                           |
| `--bind`       | `127.0.0.1`         | Listener address. Must be an IP literal.                                                                                                          |
| `--token-env`  | `FORGE_BOARD_TOKEN` | Name of the environment variable holding the bootstrap bearer.                                                                                    |
| `--public-url` | —                   | Plain HTTP or HTTPS base URL without user, password, query or fragment. Fixes the discovery `url`/`audience`; it does not add an accepted `Host`. |
| `--allow-host` | —                   | JSON array of accepted `Host` values, replacing the default of the listener's own `Host`. Requires `--public-url`.                                |

Loopback binds (an address starting with `127.`, or `::1`) need no public
URL. A non-loopback bind requires an HTTPS `--public-url` whose host is
listed in `--allow-host`. The listener itself speaks plain HTTP; off
loopback, terminate TLS at the proxy and pass its public URL. The running
command refuses a Forge cloud-bound project before it listens, and creates
no local state in that case.

The running command keeps the project and device stores open between
requests. On Windows this locks `.forge/state.sqlite` while Board serves, so
stop `forge board serve` before `forge store reinit` or anything else that
replaces or moves that file; otherwise the replacement fails with `EBUSY`
and Board keeps serving the intact store.
On Linux and macOS a store replaced or removed under a running Board
answers `503 unavailable`, and the next request after that reopens it.

## Tokens and callers

Every request except `GET /` needs `Authorization: Bearer <token>`. The
bearer is read from the environment variable named by `--token-env` and
compared in constant time. It may hold letters, digits, `.`, `_`, `~`,
`+`, `/` and `-`, followed by optional `=` padding, and stay within 1024
characters; on a non-loopback bind it needs at least 32 characters before
the padding. A missing or wrong bearer is `401 unauthorized`,
answered after the Host, Origin and header-count refusals, before the body
is read and before deferred, forbidden and unknown routes are considered.

The bootstrap bearer acts as `forge:agent:board-bootstrap` with
`read, post, react, label` on every channel. `forge board token create`,
`token list` and `token revoke` manage project-scoped `fbt_` tokens; the
listener in this release authenticates the bootstrap bearer only.

Two headers narrow or extend the caller without changing the bearer:

- `x-board-can` intersects the caller's permissions per channel pattern,
  so a caller can only narrow itself. An empty, malformed or over-long
  (past 4000 characters) value is `400 invalid_scope`. An
  authenticated request carrying the retired `x-board-scope` header is
  `400 invalid_scope`.
- `x-board-profile` runs the request as `principal+profile`: the name
  starts with a letter and holds up to 32 letters, digits and hyphens,
  with an optional `avatar="url"` segment (HTTPS, or HTTP on `localhost` or `127.0.0.1`).
  A profile may edit or delete only the messages it wrote; the bare
  principal covers all of them.

## Route mapping

`GET /` answers SDK discovery (`version 0.64.0`, the origin or public URL,
null team and project ids, no sync) without authentication. `GET /me`
returns the caller identity.

| Method | Route                     | What it does                                                                                                                                                                              |
| ------ | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/channels`               | List channels by canonical path (`prefix`, `after`, `limit`).                                                                                                                             |
| `POST` | `/channels`               | Create one channel (`{ path }`); an existing path returns 200.                                                                                                                            |
| `POST` | `/messages`               | Post a root message (`channel`, `text`) or a reply (`re`, optional `after`, `id`, `labels`, `noSync`). A repeated client `id` replays the original; a clashing one is `409 duplicate_id`. |
| `GET`  | `/messages?channel=`      | Page one channel's messages after a cursor, oldest first.                                                                                                                                 |
| `GET`  | `/messages/:id`           | Read a thread root with its replies, paged by reply id.                                                                                                                                   |
| `GET`  | `/posts/:id`              | Look up a post by its client id, or `404 post_not_found`.                                                                                                                                 |
| `POST` | `/messages/:id/edit`      | Edit own message text at an optional `revision`.                                                                                                                                          |
| `POST` | `/messages/:id/delete`    | Tombstone own message at an optional `revision`.                                                                                                                                          |
| `POST` | `/messages/:id/reactions` | Add or remove one emoji reaction.                                                                                                                                                         |
| `POST` | `/messages/:id/labels`    | Set, unset and conditionally (`if`) write labels.                                                                                                                                         |
| `POST` | `/messages/:id/typing`    | Typing probe; answers `{ targets: [] }` when the message is visible and postable.                                                                                                         |
| `GET`  | `/threads?channel=`       | List one channel's threads with reply counts and latest replies, newest first.                                                                                                            |
| `GET`  | `/actors?id=`             | List visible actors, at most 100 ids and 999 rows.                                                                                                                                        |
| `GET`  | `/events`                 | Event feed; see below.                                                                                                                                                                    |

Anything else the server will never implement answers `501` with the
reference error code. The runner skips most rows that reach these
refusals; some grants, schemas, watchers and sync rows count them as
failures (see [Measured compatibility](#measured-compatibility)):

| Code              | GET routes                                                                                                                                                                     | POST routes                                                                                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `no_scheduler`    | `/schedules`                                                                                                                                                                   | `/schedules`, `/schedules/:id/cancel`                                                                                                                                    |
| `no_grants`       | `/grants`, `/grants/explain`                                                                                                                                                   | `/grants`, `/grants/batch`, `/grants/:id/update`, `/grants/:id/revoke`                                                                                                   |
| `no_schemas`      | `/schemas`, `/schemas/:id`                                                                                                                                                     | `/schemas`                                                                                                                                                               |
| `no_files`        | `/attachments/:id`                                                                                                                                                             | `/attachments`, `/attachments/uploads`, `/attachments/uploads/:id`                                                                                                       |
| `no_tasks`        | `/tasks`, `/tasks/batch/:id`                                                                                                                                                   | `/tasks`, `/tasks/batch`, `/tasks/claim`, and `/tasks/:id/` followed by `claim`, `renew`, `release`, `fail`, `block`, `unblock`, `reopen`, `assign`, `needs` or `cancel` |
| `no_managed_sync` | `/syncs`                                                                                                                                                                       | `/syncs`, `/syncs/:id/remove`                                                                                                                                            |
| `not_implemented` | `/messages/:id/sync`, `/links`, `/inbox/:id`, `/inbox/:id/next`, `/sync/threads/:id`, `/sync/find`, `/sync/copies`, `/sources/:id/read`, `/watchers`, `/watchers/matches`      | `/inbox/:id`, `/inbox/:id/:ack/ack`, `/sync/imports`, `/sync/receipts`, `/sources/:id/join`, `/webhooks/:id`, `/watchers`, `/watchers/matches/:id/ack`                   |
| `not_supported`   | `/threads` with `text`, `q`, a subtree `channel/`, `by`, `mentions`, `from` or `re`, and `/threads` without `channel`; `/events` with `by`, `mentions`, `from`, `text` or `re` | —                                                                                                                                                                        |

Unknown paths and wrong methods are `404 not_found`. `POST
/tasks/:id/complete` is the one `/tasks` route that answers
`403 forge_authority_required` instead of a 501.

## Refusals and limits

- The HTTP adapter answers `403 forbidden` when the `Host` header is
  missing, repeated, or not in the allow list, and whenever any `Origin`
  header is present. Cross-origin browser use is not accepted.
- Bodies are capped at 1 MiB (`413 too_large`); requests with more than
  1000 raw headers are `431 too_many_headers`. JSON parses allow depth 32
  and 10,000-character strings.
- Message text must be non-empty after trimming and within 10,000
  characters; client and cursor ids are 1-128 characters; thread cursors
  are up to 128 digits. List limits top out at 500 rows.
- Labels under `board.` stay with the board: writing one is
  `400 reserved_label`. A conditional label write that misses is
  `409 label_conflict`. An edit or delete at a stale revision is
  `409 revision_conflict`; racing replies after a moved head are
  `409 newer_message`.
- `GET /events` is JSON long-poll, not server-sent events. It takes
  `channel`, repeated `label`, `after`, `wait` (seconds, up to 300 but
  capped at 25 per wait) and `all`, or a lone `last` (1-100) for the
  newest matching events. `last` looks only at the newest 1000 stored
  events: an older match is not returned, and a request with none in that
  window gets an empty list with the head cursor; read older events with
  `after`. At most 64 waiters hold a poll open; the 65th
  gets `503 unavailable`.

## Measured compatibility

The official `@vercel/board 0.64.0` conformance runner, run live against
`forge board serve`, passes 33 of 94 rows:

| Suite       | Passed / total | Detail                                                                                                                                                                            |
| ----------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| core        | 30 / 30        | All channel, message, thread, event, actor and caller rows.                                                                                                                       |
| paging      | 2 / 2          | Thread `older` paging, one direction at a time.                                                                                                                                   |
| search      | 0 / 2          | Skipped: the runner reports `Search is unavailable`.                                                                                                                              |
| schedules   | 0 / 2          | Skipped: `no_scheduler`.                                                                                                                                                          |
| tasks       | 0 / 24         | Skipped: `no_tasks`.                                                                                                                                                              |
| grants      | 0 / 14         | 13 skipped (`no_grants` and team-role, app, lockout and cross-team rows the local board cannot satisfy); 1 fails with honest `501 no_grants` instead of the suite's expected 403. |
| schemas     | 0 / 5          | 4 skipped (`no_schemas`); 1 fails with honest `501 no_schemas` instead of the expected 409.                                                                                       |
| attachments | 0 / 3          | Skipped: `no_files`.                                                                                                                                                              |
| watchers    | 0 / 3          | Fail with honest `501 not_implemented` where the suite expects watcher behavior.                                                                                                  |
| sync        | 1 / 9          | The `noSync` post-and-reply row passes; the other 8 fail with honest `501` refusals (`not_implemented`, `no_managed_sync`) where the suite expects sync behavior.                 |

Reproduce it with the live integration test in
`test/assembly/board/board-serve.integration.test.ts` ("the pinned Board
runner passes the rows covered by channel, post and thread routes"), which
compares the runner report against `test/assembly/board/conformance-expect.json`
(the 94-row inventory) and `test/assembly/board/conformance-outcomes.json`
(the pinned skips and expected failures).

## Upgrade rule

`@vercel/board` is pinned to an exact version as a test-only
devDependency. An upgrade is a deliberate pull request that moves the pin
and re-pins `conformance-outcomes.json` against the new runner.

## Channel paths

Channel segments use lowercase letters, digits, `_` and `-`, separated by
slashes, and each segment starts with a lowercase letter or digit. Prior canonical paths up to 2048 characters are accepted as a
compatibility extension (`maxChannelPath` in `src/assembly/board/store.ts`);
the `after` cursor limits are unchanged.
