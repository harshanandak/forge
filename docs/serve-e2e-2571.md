# forge serve two-machine self-host E2E evidence (forge-2571)

Live acceptance proof for `forge serve` (forge-2568/2569/2570) on
`origin/main` at `e1514dc1`, run 2026-12-10 on boxes-forge-new with the
packed artifact CI builds (`bun run build`, then
`npm pack --ignore-scripts`): `forge-workflow-0.0.17.tgz`,
SHA-256 `bc5ab7db1e1443c19bb1f8d69839b1ac0d129d503149e9b553deb1437dfb8f69`,
`forge --version` → `0.0.17` on both clients. Bun 1.4.4, Node v24.22.3.
Zero Cloudflare account/login and zero Clerk were used: client/server
environments were scrubbed of `CLOUDFLARE*`/`CLERK*` variables (checked:
none present), `cloudflared` was never invoked, and both client configs
enable only the builtin `forge/work`, `forge/cloud` and `forge/memory`
blocks. All device tokens were passed by stdin or `0600` files only,
never on a command line, never printed (`token_printed=False` asserted
on every connect), and the token files were deleted after the run.

## Machine B: degraded proof, clearly labelled

The second VM (instabox-forge-lanes, `100.64.80.114`) is on the same
tailnet and online (`tailscale ping` 14–24 ms, `Online: true`), but could
not be executed on: `t3_environment_links` returned no linked
environments, and `ssh boxes@100.64.80.114` answered
`Permission denied (publickey)` (exit 255); `tailscale ssh` failed host
key verification. Per the task fallback, machine B was therefore the
separate OS user `user` on this box, with its own HOME
(`/home/user`), checkout, device root, credential store, SSH keypair and
installed packed forge. Users, homes and credential stores are genuinely
separate; the host itself and the loopback/tailnet-IP network paths are this
host's. SSH transport was exercised client-side as user `user` →
`boxes@127.0.0.1` (key auth, `BatchMode=yes` supervisor args), and the
tailscale transport over this host's tailnet address
`100.92.170.78`. Treat network-traversal results as path proofs on one
host, not as measurements across the 14 ms tailnet link to instabox.

## Commands (secrets omitted)

```sh
# machine A, in a checkout with the builtin forge/serve block enabled
forge serve init --data-dir <data-dir>
forge serve register --data-dir <data-dir> --project e2e2571
forge serve device mint --data-dir <data-dir> --project e2e2571 \
  --device machine-a --session sa --ttl-ms 7200000   # token -> 0600 file
forge serve device mint --data-dir <data-dir> --project e2e2571 \
  --device machine-b --session sb --ttl-ms 7200000   # token -> 0600 file, copied to B
forge serve start --data-dir <data-dir> --bind 127.0.0.1 --port 18787

# both clients: checkout enables forge/work + forge/cloud (+ forge/memory),
# carries the same .forge/project.json identity, FORGE_DEVICE_ID and
# FORGE_SESSION pinned to the minted device/session
forge remote connect http://127.0.0.1:18787 --token-stdin --project e2e2571
forge remote connect ssh://boxes@127.0.0.1 --token-stdin --project e2e2571 \
  --serve-port 18787 --local-port 18888
forge remote connect tailscale://boxes-forge-new --token-stdin \
  --project e2e2571 --serve-port 18787
forge remote connect http://100.92.170.78:18787 --token-stdin --project e2e2571

forge issue create --title "..."
forge issue show --id <id>
forge issue comment --id <id> --body "..."
forge issue comments --id <id>
forge issue claim --id <id> --ttl-seconds 600
forge memory add --input '{"text":"...","level":"project"}'
forge memory add --input '{"text":"...","level":"device"}'
forge memory search --input '{"query":"...","level":"device"}'
forge serve device revoke --data-dir <data-dir> --project e2e2571 --id <token-id>
forge serve backup --data-dir <data-dir> --out <backup-dir>
forge serve restore --from <backup-dir> --data-dir <fresh-dir>
forge remote disconnect
```

WebSocket scenarios used a small Node probe holding a `/sync` socket
with machine B's token: `ping`/`pong`, live push after an A-side
`issue create` CLI write, a 45 s idle hold, a close → offline writes →
reconnect `hello {epoch, head}` catch-up, and a socket held open across
a device revoke. A raw HTTP `command` probe with B's token supplements
CLI results where the CLI masks server error codes (see Failures).

## Results per scenario × transport

| Scenario                                   | Direct loopback | SSH via `forge remote connect` | SSH manual tunnel* | `tailscale://` name | Tailscale IP |
| ------------------------------------------ | --------------- | ------------------------------ | ------------------ | ------------------- | ------------ |
| B connect `--token-stdin`                  | PASS            | **FAIL**                       | PASS               | **FAIL**            | PASS         |
| A create → B show                          | PASS            | blocked                        | PASS               | blocked             | PASS         |
| B comment → A comments                     | PASS            | blocked                        | PASS               | blocked             | PASS         |
| Claim race, A first (exactly one wins)     | PASS            | blocked                        | PASS               | blocked             | PASS         |
| Claim race, B first (exactly one wins)     | PASS            | blocked                        | PASS               | blocked             | PASS         |
| Memory project add/search sync             | FAIL            | FAIL                           | FAIL               | FAIL                | FAIL         |
| Memory device add/search cross-machine     | FAIL†           | FAIL†                          | FAIL†              | FAIL†               | FAIL†        |
| WS live push to B after A write            | PASS            | blocked                        | PASS               | blocked             | PASS         |
| WS idle 45 s, no leak                      | PASS            | —                              | —                  | —                   | —            |
| WS reconnect hello catch-up                | PASS            | blocked                        | PASS               | blocked             | PASS         |
| Revoke B → socket 4401, B refused, A works | PASS            | blocked                        | PASS               | blocked             | PASS         |

\* Manual `ssh -N` with the supervisor's identical arguments, then B
connects to the forwarded loopback port. This isolates the supervisor
bug below from the tunnel/client path, which works.

† Device-level `memory.add`/`memory.search` work locally on each
machine (A finds its own note); the note does not cross to B
(`matched: 0`) on any transport. See Failures.

Transport-independent scenarios, run once on the same server data:

| Scenario                                                               | Result |
| ---------------------------------------------------------------------- | ------ |
| `kill -9` serve → restart → state intact                               | PASS   |
| `serve backup` → `serve restore` to fresh dir → pre-backup token works | PASS   |
| Final `ps`: no leaked serve/tunnel/ssh test processes                  | PASS   |

## Observed evidence

- Connect: every successful `remote connect` exited 0 in 485–649 ms with
  `transport` reported (`direct` for http forms, `ssh` only in the
  post-fix check below), `binding:"created"`, and no token in output.
- Cross-read: A-created `e2e2571-1` ("E2E2571 direct alpha …") was shown
  by B with the exact title; B's comment body was returned by A's
  `issue comments`. Same shapes on the SSH-manual and tailscale-IP runs
  (issue ids `e2e2571-7`, `e2e2571-18`).
- Claim races: A-first — A `issue.claim` exit 0 (`generation: 1`, lease
  holder device `machine-a` on `issue.show`), B claim exit 1, and a raw
  B-token command returned `409 LEASE_HELD` ("leased by device
  machine-a … session sa"). B-first on a second issue — B claim exit 0
  (holder `machine-b`), A claim exit 1. Exactly one winner in both
  directions, on direct, SSH-manual and tailscale-IP.
- WS push latency (B socket, A CLI write): socket open 12–16 ms;
  spawn→`changed` frame 460 ms (direct), 490 ms (SSH-manual), 546 ms
  (tailscale-IP), of which the A CLI itself took 479/519/572 ms — the
  frame arrived 19–29 ms _before_ the CLI exit event each time, i.e.
  the server pushes at commit, before the writing CLI finishes
  printing. Frames matched the new issue id with the expected
  `sha256:` epoch and head.
- WS catch-up: after closing B's socket and writing two issues from A,
  reconnecting and sending `hello` returned a `changed` frame covering
  both missed ids (`head` 10→12 direct, 23→25 SSH-manual, 44→46
  tailscale-IP) 2 ms after the hello, socket open 3–5 ms.
- WS idle: a corrected probe held B's socket 45 s with no unsolicited
  frames (`framesBeforeSecondPing` still 1, the initial pong), a second
  `ping` after the hold received its `pong`, the serve pid was unchanged
  (`nlwp` 7→11 across the hold, its normal thread-pool range; 11 was
  also the steady value in the main run), and `/healthz` stayed green.
  After `remote disconnect` and server stop, filtered `ps` showed no
  `forge serve start`, `remote-tunnel` or test `ssh -N` processes.
- Revoke: with B's socket open and ponging, `serve device revoke`
  closed it with code `4401` on all three transports (2.9–17.7 s after
  probe start; the CLI revoke writes the registry directly, so the
  running server notices on its heartbeat/frame recheck). B's next CLI
  `issue.show` exited 1; a raw B-token command returned
  `401 AUTH_REVOKED` ("Token was revoked"). A's token kept working
  (`issue.show` exit 0) throughout.
- Kill -9: after `kill -9` of the serve pid, `/healthz` failed; after
  restart on the same data dir, A's `issue list` showed the direct-stage
  alpha issue with its lease intact.
- Backup/restore: `serve backup` wrote `serve-meta.sqlite`
  (28,672 bytes) and `e2e2571.sqlite` (77,824 bytes) plus a
  `manifest.json` with SHA-256/size per file; `serve restore` into a
  fresh empty data dir succeeded; the restored server on port 18788
  answered `issue.show` with HTTP 200 using a token minted before the
  backup (but after all revokes), proving seals/tokens survive restore.

## Failures and follow-ups

1. **`forge remote connect ssh://…` cannot succeed at `e1514dc1`
   (fixed separately).** Exit 1 after 30,677 ms:
   `UNAVAILABLE / The tunnel did not become ready`. Root cause proven:
   `runRemoteTunnelProcess` creates its process port with
   `createProcessPort()` and no supervision options, and the adapter
   refuses every run without them (`INVALID_OPTIONS`), so the
   supervisor's `ssh` child never starts (state cycles
   `starting`/`backoff`, no ssh in `ps`); a direct probe of the packed
   port reproduced throw-vs-exit-0 with/without supervision. Manual
   `ssh -N` with identical args works and all SSH-column scenarios pass
   through that tunnel (above). Fix PR:
   https://github.com/harshanandak/forge/pull/1231 declares supervision
   for the tunnel port and adds a built-entrypoint `ready` test; with
   that build the same `remote connect ssh://…` exited 0
   (`transport:"ssh"`, `tunnelState:"ready"`, issue show over the
   tunnel OK, disconnect `tunnelStopped:true`, `ps` clean). The fix is
   deliberately not in this evidence commit's baseline; re-running the
   SSH column belongs after #1231 merges.
2. **`tailscale://<name>` connect fails on this host's DNS config.**
   Exit 1: `UNAVAILABLE / The remote server did not answer its health
check`. Diagnosis: this box runs with Tailscale DNS disabled
   (`tailscale dns status`: "Use Tailscale DNS: disabled";
   `/etc/resolv.conf` is only `8.8.8.8`; `getent hosts
boxes-forge-new.tail02ec01.ts.net` fails for both users), so the
   DNS-name origin the transport builds cannot resolve here. The
   tailscale-IP form works fully (column above). On a client with
   MagicDNS/`accept-dns` enabled the name form should resolve; either
   way this deserves a docs note or an IP-fallback follow-up.
3. **Memory does not sync through `forge serve` at this commit.**
   `memory.add` with `level:"project"` in a cloud-bound project exits 1
   `UNAVAILABLE` — "Local project-state writes are unavailable because
   this block has no cloud version" (forge-1345); `level:"device"`
   writes succeed locally and search finds them locally, but B searches
   return `matched: 0` for A's notes (and vice versa). Transport
   independent; needs a cloud version of the memory block before this
   scenario can pass.
4. **Minor: CLI masks precise server codes.** Losing claim races and
   revoked-token calls surface in the CLI only as
   `UNAVAILABLE / The Forge cloud gave no usable answer`, where raw
   HTTP shows `409 LEASE_HELD` / `401 AUTH_REVOKED`. Relatedly, during
   bring-up a mismatched `FORGE_SESSION` (not the minted session)
   produced the same masked failure on every bound op while raw HTTP
   with the token worked. Consider mapping these codes through.
5. **Minor: push timestamping.** Push frames arrive at commit, before
   the writing CLI exits, so "latency after CLI exit" is slightly
   negative (−19…−29 ms); spawn→frame (460–546 ms, mostly CLI startup)
   is the honest end-to-end number from this run.

Notes on method: the first tailscale attempt had a driver bug (it
continued after the failed name-form connect, so B's ops ran against an
unbound local store); that attempt's tailscale rows were discarded and
the stage was rerun with connect gating — the tailscale-IP column above
is the rerun. The first 45 s idle probe matched a stale pong; the idle
row above is from a corrected probe that counts a second pong.
