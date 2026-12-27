# Internal canary check

`canary.ts` answers one question on one machine: does this packaged Forge build
work here? A second command compares the machines.

It is one file with no dependencies. Copy it to any machine with Node 24.15 or
newer, npm and Git. No Forge checkout is needed.

## Check one machine

```sh
node canary.ts run \
  --forge forge-next \
  --tarball southbrick-forge.tgz \
  --expect-sha256 <SHA-256 of the approved tarball> \
  --commit <full commit the tarball was built from> \
  --previous-tarball previous-forge.tgz \
  --machine windows-1 \
  --out windows-1.json
```

- `--forge` is the installed launcher: a command name or a path. The script only
  asks it for its version. It never installs, updates or switches it.
- `--previous-tarball` is optional. Without it, `rollback` is not executed.
- `--machine` is the label shown in results. Don't use the real host name.
- `--work-dir` is optional: an existing folder to work in, instead of the system
  temporary folder. If Windows proofs fail with `UNAVAILABLE`, Forge probably
  refused the temporary folder because other accounts can change a folder above
  it. Pass a folder in your user folder, outside any Git repository.

Everything happens in a new folder with its own home, npm cache and Forge device
folders, which is removed at the end. The script refuses to start inside the
real Forge device folder. npm downloads Forge's dependencies from the registry,
which takes most of the time.

The result file holds the label, the commit, two digests and the proofs. It has
no user name, host name or path.

## Check two machines together

Do this once for each direction, in a project that both devices share. If trust,
the project or the artifacts block is missing, the script stops and prints what
a person must type. On the machine that answers:

```sh
forge-next mesh listen --port 4820
node canary.ts offer --forge forge-next --project . --to laptop --machine windows-1 --commit <full commit>
```

`--to` is the other device's Forge name. `offer` prints the `pair` command to
type on the machine that asks. Replace `FORGE_LAUNCHER` in the printed commands
with the local Forge command on each machine. Press Enter in `offer` when `pair`
is done.

Both use the real Forge device folder and remove their own files, named
`forge-canary-…`, and offers at the end or on Ctrl-C.

## Compare machines

```sh
node canary.ts compare windows-1.json linux-1.json windows-to-linux.json linux-to-windows.json
```

Given every result, this prints proofs by machine and direction, and one answer:

| Answer       | Exit code | Meaning                                                |
| ------------ | --------- | ------------------------------------------------------ |
| `PASS`       | 0         | Same build everywhere, and every proof passed.         |
| `FAIL`       | 1         | The builds differ, or a proof failed.                  |
| `INCOMPLETE` | 2         | Nothing failed, but a proof is missing or did not run. |

`run` uses the same answers for one machine. Exit code 2 also means the command
could not start; the reason is printed.

Today the answer is never `PASS`, because some proofs below can't run yet.

## What each proof means

| Proof                 | What passed means                                                                                                                                                                     |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `approved-digest`     | The tarball has the approved SHA-256, installs, and was built from the given commit with no local changes. Also records a digest of the installed files, so machines can be compared. |
| `update-identity`     | The machine's live launcher reports that same commit. Not executed if the launcher can't say.                                                                                         |
| `lease-contention`    | Three times, six processes claimed one issue at once. One won, five were told it was taken, and one of those could claim it after release.                                            |
| `external-block`      | Always not executed for now, see below.                                                                                                                                               |
| `rollback`            | Records written by the previous build, then opened by the new one, are all readable by the previous build after restoring the backup. Also says whether it can read them without it.  |
| `no-cloud`            | The project has no Forge server or saved login. Can't see network traffic, other projects or reports.                                                                                 |
| `device-status`       | The other device answered directly and runs the given commit.                                                                                                                         |
| `artifact-round-trip` | A text file, a binary file and one of exactly 16 MiB arrived with the same bytes.                                                                                                     |
| `revocation`          | A file never offered and a withdrawn one were refused. An interrupted 16 MiB copy left no entry and no extra bytes after retry.                                                       |
| `trust-removal`       | Always not executed: removing trust needs a person. The result says what to do.                                                                                                       |

`revocation` stops a fetch only if it sees a new, partially written staging file
for that process with the expected bytes. Forge buffers the download in memory
before staging it. This checks interruption of local storage only. If the partial
write cannot be observed and stopped, the proof reports `NOT_EXECUTED`.

`external-block` adds a block from another publisher, checks that Forge refuses
to run it before approval and refuses to approve it without a person, then
removes it and checks its command is gone. If any of that goes wrong it fails.
Approving the block needs a person's reply, so calling it, and refusing it again
after its files change, are not tried. The script does not get around that.

## Add a proof

Add one entry to the `proofs` list in `canary.ts`: an id, a sentence and a
function. Return a sentence for a pass, call `must(condition, sentence)` for a
failure, or `skip(sentence)` when the check can't run. Write sentences without
paths or names, because they go in the result file.
