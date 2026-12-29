Decisions needed: none.

# Hot command performance

Goal (forge-2712): hot local reads (`issue list`, `issue show`, `issue ready`, `memory search`)
answer as fast as the raw `git` call a script would make, at most 50–100 ms p50 on Windows and
under 50 ms on Linux. Cloud and `/mcp` reads have their own audit and plan in forge-2798.

## Reproduce

```sh
bun run build
node tools/bench/hot-vs-git.ts --root "$USERPROFILE" --runs 21 --calls 30 --json out.json
```

`hot-vs-git.ts` makes a disposable git project with the work and memory blocks, 20 issues and a
memory note, then times every case in interleaved rounds (order reversed on alternate rounds) after
one warm-up. It samples CPU load before and after and refuses to record above `--max-busy`
(default 25%). `--shim <exe>` adds a native named-pipe client to the IPC floor. `--root` must be a
folder the device record store accepts; on Windows a temp folder is refused as an unsafe ancestor.

It runs `hot-phases.mjs` for the breakdowns; that script imports the built assembly in-process. `cold` reports node boot, module load,
composition, work and close for one call. `reuse` and `recompose` report per-call cost for 30 calls
on one assembly (long-lived, or `--single-flight` evidence reuse) or a fresh assembly per call.

## Baseline (Windows, loaded host)

Windows 11, Node 24.18.0, 8 CPUs, base `7333c5f`. The host was 86–99% busy from other work, so
p50/p95 are inflated and noisy; the min column is the closest to an idle machine. Final numbers are
re-recorded on a quiet host with each implementation PR.

| Group  | Case                   | p50 ms | p95 ms | min ms |
| ------ | ---------------------- | -----: | -----: | -----: |
| floor  | node -e 0              |    344 |    768 |    103 |
| floor  | bun -e 0               |    138 |   1328 |     64 |
| floor  | git --version          |    185 |   1863 |     66 |
| floor  | sh -c true             |    218 |    869 |    109 |
| shim   | node ipc client        |    310 |   1250 |    132 |
| shim   | bun ipc client         |    433 |   1187 |    109 |
| shim   | native ipc client      |    140 |    629 |     47 |
| forge  | forge --version        |    299 |    808 |    132 |
| forge  | forge issue list       |   2376 |   4701 |   1265 |
| forge  | forge issue show       |   2849 |   4428 |   1259 |
| forge  | forge issue ready      |   2579 |   6018 |   1192 |
| forge  | forge memory search    |   2191 |   2944 |   1113 |
| git    | git ls-tree (list)     |    158 |    600 |     60 |
| git    | git show (show)        |    169 |    414 |     67 |
| git    | git status --porcelain |    186 |    434 |     65 |
| git    | git grep (search)      |    158 |   1096 |     67 |
| script | sh issue-list.sh       |    473 |   1667 |    161 |
| script | sh issue-show.sh       |    614 |   1928 |    174 |
| script | sh status.sh (3 git)   |   1019 |   3165 |    575 |
| script | sh memory-search.sh    |    477 |   1736 |    154 |

Cold phases, median ms (wall is spawn to exit):

| Command       | wall | node boot | module load | compose | work | exit+other |
| ------------- | ---: | --------: | ----------: | ------: | ---: | ---------: |
| issue list    | 2719 |       133 |         579 |       5 | 1141 |        860 |
| issue show    | 1454 |       121 |         479 |       5 |  690 |        159 |
| memory search | 2446 |       153 |         801 |       6 | 1246 |        239 |

Warm in-process per-call cost, p50 ms:

| Command       | long-lived host | oneShot block sharing | fresh assembly |
| ------------- | --------------: | --------------------: | -------------: |
| issue list    |            1479 |                   554 |            424 |
| issue show    |            1136 |                   291 |            730 |
| memory search |            1350 |                   454 |           1054 |

An earlier run at 68–100% load measured the same shape lower: `git` min 57–68 ms, `node -e 0` min
87–109 ms, a native no-op 42–47 ms, cold forge reads 1.0–2.3 s (boot ~70, module load 250–300,
compose ~4, work 380–420 ms) and warm oneShot calls of 110–140 ms (`issue show`), ~125 ms
(`memory search`) and ~195 ms (`issue list`).

## Findings

1. **A Node client cannot beat `git.exe` on Windows.** `node -e 0` alone costs more than a whole
   `git` call. Only a native client over a named pipe lands at the `git` floor (min 47 vs 66 ms).
2. **Pipe EOF costs ~61 ms.** Over a Windows named pipe the reply bytes arrive in ~0.4 ms, but
   end-of-stream and close take ~61 ms in libuv. A daemon reply must be framed and the client must
   exit on the frame, not on EOF.
3. **Config is resolved two or three times per command.** The CLI lists the catalog to parse argv
   (one snapshot), invoke reads `config.show()` again, and the direct invoke builds a second
   snapshot. Each snapshot is ~36 ms warm: `config.show` ~17 ms (project detection ~8.5 ms, mostly
   `stat`/`readdir`/`realpath` probing; file read ~3.8; resolve ~3.5; block schemas ~2.9), a
   `Catalog` rebuilt per block ~8 ms, composition ~5 ms and block docs ~4 ms.
4. **Every work command starts `git config --get remote.origin.url`** to derive the id prefix. It
   runs through the native process supervisor and costs 76–411 ms per call on this host; it
   overlaps block capture, which hides part of it. A warm host can answer it from memory, keyed on
   the git config files it read.
5. **Cold load is file-system bound.** One `issue show` in this repository reads 189 module files
   with 620 `realpath` calls (forge-2712), opens 159 block files with three `stat` each
   (forge-2713) and makes ~200 `stat` calls in project detection.

## Cloud and `/mcp` reads (in-process audit)

Bun test fixture of the project Durable Object, warm image, host at 100% CPU. Not measured yet:
workerd, a multi-bucket store, the live `/mcp` Clerk path.

| Read          | warm p50 ms | first call after a cold DO, ms | Cost                                    |
| ------------- | ----------: | -----------------------------: | --------------------------------------- |
| memory.search |     2.4–3.5 |                         64–205 | linear scan decoding every note         |
| issue.list    |       18–68 |                        134–769 | sorts and decodes every record per call |
| issue.show    |         2–3 |                                | one keyed read                          |
| decision.list |           3 |                                | decodes every decision key              |
| memory.show   |     1.3–1.7 |                                | one keyed read                          |

Warm reads read no SQL rows since the paged image landed; what remains is JavaScript decode work
that grows with the project. forge-2798 holds the plan: per-image-generation read indexes, an
inverted index for memory search, a cached `/mcp` token and membership check, and checkpointed cold
starts.

## Warm daemon

`forge <command>` first asks a per-user daemon for the answer by default (set `FORGE_DAEMON=0` to
disable it and run every command in-process). The daemon is one
Node process per device root and build (`\\.\pipe\forge-daemon-<hash>` on Windows,
`<device root>/daemon-<hash>.sock` elsewhere). Each message is a 4-byte little-endian length and a
JSON body; the client exits on the reply frame, not on end-of-stream. Before the request (and the
caller's environment) is sent, each side proves with an HMAC over the other's nonce that it holds
the daemon's random key, which lives in a private file in the device root. The client uses the key
only when the device root and key file pass the device privacy check. Another local user who takes
the pipe name first gets no request, and cannot run reads.

- **What it serves:** reads only. An operation runs in the daemon when it declares no effects, is
  not leased and is not foreground-only. The CLI handles other operations, `--mcp` and `--hook` locally.
- **Fresh results:** the daemon keeps one assembly per project folder, device root, checkout layout
  and environment, up to 12. Calls run in order within each workspace and concurrently across
  workspaces. Each call rereads config and state. A new workspace replaces the least recently
  used idle one. The CLI handles the read locally if every slot is busy, the queue wait reaches
  one second, or a database lock blocks the read for 250 ms. Disconnecting cancels only that caller's read.
- **Lifecycle:** the first call with no daemon runs in-process and starts one in the background. It
  exits after 10 idle minutes. A rebuilt or upgraded package uses a new address, so it never talks
  to an old daemon.

Measured on the loaded Windows host (Node 24.18, 3 issues): warm `issue show` 280–420 ms end to end
against 810–910 ms in-process; the daemon's own share is 95–180 ms per call. Daemon RSS ~100 MB.

## Plan

1. Benchmark harness and this baseline.
2. Resolve config once per command and trim the invoke path.
3. A warm local daemon (on by default, opt out with `FORGE_DAEMON=0`, exits after 10 idle minutes) around one engine
   per workspace that keeps the snapshot, store and read indexes. It answers typed operations over
   framed named-pipe or Unix-socket messages and refreshes on writes or revision changes.
4. A thin `bin/forge.js` client, a `forge mcp` bridge to the same daemon, then a native client to
   reach the `git` floor. Every client falls back to the in-process engine.
5. Cloud and `/mcp` read indexes (forge-2798).
