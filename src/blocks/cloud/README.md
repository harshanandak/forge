# Forge auth login

The standard Worker entry points refuse cloud requests until the v3 launch. These instructions describe existing rehearsal and custom deployments, which are outside the supported boundary of Forge 0.0.1.

Consumer: the owner of a Forge cloud project, logging a second machine or a cloud agent in to it with `forge auth login`.
Enable the `forge/cloud` built-in block in `.forge/config.yaml` (`blocks: { cloud: { source: { builtin: forge/cloud } } }`).

`forge auth login --origin <https origin> --project <name>` starts a device login against the Forge cloud Worker,
prints the approval link and a short code on stderr, and polls at the server's pace until the owner approves
it in a browser. Open the link on any device where you can sign in as the project owner, including a phone.
Check that the approval page shows the code from your terminal. Sign-in needs no administrator privileges.

The code and link are sensitive, short-lived login information. Anyone who has them before they expire can
see the project and device on the approval page, along with the session for a session-bound login. They can
also use up this login's browser slots. Approval requires browser confirmation and verified sign-in by the
project owner. After approval, the device that started the login uses its private polling code to redeem
the credential. Do not paste the code or link into public logs or CI output.

Before opening the browser, the command prints one `forge-login-pending ` line on stderr followed by JSON with
`url`, `code` and `expiresAt`. The expiry is the polling deadline in UTC.
After approval, the command saves this device's credential in `~/.forge/cloud/credentials.json` and writes the project's
`.forge/cloud.json` binding last. The final result on stdout holds the origin, project, device, token id and expiry;
it never holds the token. Later logins need no flags: the binding supplies the origin and project, and login never
changes an established binding.

The operation is for a person at a terminal (`callers: ["human"]`), so it is not an MCP tool: it prints a code for a
browser and waits for a human. It takes a bounded wait (the code's own lifetime) and holds no lock while waiting.

`forge remote connect <url> --token-stdin|--token-file <p> [--project <name>]` binds a checkout to a
self-hosted `forge serve` instead: it stores the resolved base URL and a device token minted by
`forge serve device mint` in the same private credential file and binding, read only from stdin or a
file and never printed. URLs may be direct http(s) origins, `ssh://user@host[:port]` (a supervised
SSH tunnel), `cloudflared://<serve-port>` (a supervised Cloudflare quick tunnel), or
`tailscale://<machine>` (resolved through the tailscale CLI). Connect first reads the project
once with the token. If the server refuses it, connect fails with the server's code and saves nothing.
The server does not send the token's expiry, so none is stored or shown. `forge remote status` says
`configured`: it reports what is saved on this device and does not contact the server. Run
`forge issue list` to check the connection. `forge remote disconnect` removes it and stops any tunnel supervisor.

Offline edits default to off. Run `forge remote edits --offline on` on this device.
The background refresher sends saved comments and issue creations when Home is reachable. After Forge exits,
sending resumes on the next command connected to that Home.
Run `forge remote edits --send` for one pass to the connected Home.
If a creation may have arrived, background delivery pauses there. Run that command
to recover its number before later comments go through. A comment on a local
reference such as Q1 is rejected and never saved. Use the Home number instead.
Run `forge remote edits --offline off` to stop sending and keep saved edits.
Run `forge remote edits --text` to review local references, or add `--all` for earlier Homes.
After checking the destination, `forge remote edits --discard Q1` removes the local entry.
If an attempt may have reached Home, check there first and add `--maybe-sent` to discard.
Discarding a confirmation leaves the delivered edit at Home.

With offline edits on, `issue comments` shows waiting text after Home records. `issue show`
counts it and `issue list --text` marks affected rows. Waiting creations appear separately until Home assigns an issue number. JSON and MCP keep device notes in
`local` beside `result`. If Home is unreachable, show, list and comments return `INCOMPLETE`
with the last copy for that request when available. Check claims again online.
The next successful read of `issue.show`, `issue.comments`, `issue.list`, `issue.ready` or `issue.blocked` reports delivery or a decision once. Writes to `issue.create`, `issue.comment`, `issue.checkpoint`, `memory.add` and `decision.propose` also qualify unless they are dry runs or use an explicit intent.

Dump allows 12 days overall. If interrupted, the server is unchanged. Discard any folder marked `.incomplete` and retry in a new folder. Adjust `operationTimeouts["cloud.remote-dump"]` in milliseconds within `runtime.timeoutMs` if needed.

Restore allows 12 days overall. An interruption leaves local pages unchanged. Check server status before restarting at page 0 because the last page may have committed. Adjust `operationTimeouts["cloud.remote-restore"]` in milliseconds within `runtime.timeoutMs` if needed.

Run `forge remote dump <origin> --project <project> --admin-token-file <private-file> --out <new-folder>`
to save v2 restore pages in filename order. A folder containing `.incomplete` is unusable.

Run `forge remote restore <origin> --project <project> --admin-token-file <private-file> --from <folder>`
on an empty v2 target. Retries restart at page 0. Keep the table totals and `stopWindow`.

Owners can run `forge remote status <origin> --project <project> --admin-token-file <private-file>`
outside a checkout to read v2 dump capacity or v3 checkpoint and restore state.

`forge remote hold <url> --project <name> --admin-token-env <NAME>` shows whether
the project is free, held or reserved for a named move. It works without a checkout.
For a hold, it shows the host's time and the device the client reported, which is not verified.
Holds placed by older versions say "not recorded".
Use `--admin-token-file <path>` instead to read a private file. Upgrade older hosts first.
For a plain hold, add `--release --confirm-stopped` only when certain the earlier move
stopped. Releasing during a move can lose writes. If the move finished and the target
may be accepting writes, keep the source held. This command cannot cancel a reservation.

`forge remote migrate <url> --source-admin-token-file <p> --target-admin-token-file <p> [--project <name>]`
moves the bound Forge Cloud project to an empty forge serve project. It holds the source, exports and
restores the project, verifies the bytes, promotes and resumes the target, then mints this device a
seven-day serve credential and replaces the local credential and binding. The credential works only
for the session that ran the command; another session gets `AUTH_DEVICE_MISMATCH`. The minted token is never
printed. The source stays held as the rollback snapshot; a failure that can leave it held names the
release call. A rerun uses `.forge/remote-migrate.json`, a local file without secrets, to finish an
interrupted promotion instead of starting over. The journal is removed when migration succeeds.
`--preview` only reads both hosts, in either direction, and changes no project data and nothing in this
checkout. It reports blockers, steps, approvals and unknowns. A move to Forge Cloud can only be previewed.

The block calls the `forge.cloud-login@1` service, which owns the HTTPS client, the private
credential file and the binding file. It also opens the code link through the process adapter
(`open` on macOS, `xdg-open` on Linux, `rundll32.exe` on Windows); `FORGE_NO_BROWSER=1` disables it. The device id sent to the server is the local id when the server accepts it,
otherwise `device-` plus the SHA-256 of the local id.
