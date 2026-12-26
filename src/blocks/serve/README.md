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
