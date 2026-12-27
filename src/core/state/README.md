# State owner

## Namespace format

State namespaces accept existing block IDs verbatim and two host-selected forms:

- `~builtin/<name>`, with a single kebab-case name of up to 64 characters.
- `~copy/<tag>/<digest>`, with a single kebab-case tag of up to 61 characters
  and exactly 64 lowercase hexadecimal digits for the SHA-256 digest.

Namespaces are at most 132 characters. State events use
`<namespace>:<noun>.<past-participle>@<major>` and are at most 200 characters.
The event namespace and the namespace in its type must agree when the owner
replays history. Block manifests and public cloud state requests still use
the block ID grammar, which excludes the initial `~`.

Migration `010_internal_namespaces` marks the ledger for this format. It
preserves existing keys and tables. Current owners can restore older backups
through the normal staged migration path. Older binaries refuse a marked
store at writable initialization and refuse marked snapshots on restore.
To downgrade, restore a pre-upgrade backup with the older binary. Keep
the marker on stores that have used the new format.

### Report storage identity

The assembly selects the namespace from the configured source and captured block
in the same invocation snapshot. Ordinary state and level-scoped state use that
selection, including device records, the current project and read-only peers.
The sync and async state interfaces use the same namespace for a given capture.

| Configured source and captured identity                         | Namespace                             |
| --------------------------------------------------------------- | ------------------------------------- |
| Installed `forge/report` source with a matching shipped capture | `~builtin/forge-report-v1`            |
| Path or package copy declaring `forge/report`                   | `~copy/report/<captured SHA-256 hex>` |
| Other block IDs                                                 | The exact manifest ID                 |

`forge.device-project-state@1` stores its records in the device store under
`~copy/device-project/<SHA-256 hex>`, hashing the namespace above with the project manifest ID.

The installed report namespace stays stable across package updates. The host
requires the built-in source key, shipped flag and captured manifest ID to agree
before using it. Copy namespaces follow the full captured digest, so identical
copies share state across configured instances and changed captured bytes start
fresh state. Instance names, noun renames and folder paths carry no state
authority. A copied package needs normal admission and any required effect
grants, even when its bytes match the installed block.

Legacy `forge/report` records stay on disk for explicit owner recovery. The
legacy ID cannot establish which implementation wrote a record, so neither new
namespace adopts those records automatically. Keep the original store or backup
for recovery. A read never falls back to the legacy ID.

This boundary is specific to reports. The public cloud namespace admission still
uses block IDs. The report filing operation and its installed-package privacy
checks are tracked separately in forge-1981.

### Block source identity

`verifiedSource` in `src/assembly/block-source-identity.ts` says where a configured block comes from,
and `sourceKey` turns that into a stable string without a file path. Namespaces do not contain it.
The source note below uses it to decide which block may use a namespace.

Block IDs whose publisher is reserved for Forge (`forge/…`, `forge.tools/…`, `dev.forge/…`) load only
from the built-in source they name. A folder or package block using one is refused with
`NAME_RESERVED` at check, add, approval and use, even with an approval stored earlier. It stays listed
with that reason until removed from settings, and records under its ID are left alone.

| Configured source | Identity                                                              |
| ----------------- | --------------------------------------------------------------------- |
| Built-in          | The registered block ID                                               |
| Package           | The installed package name Forge resolved, not one the block states   |
| Folder            | The project manifest ID, shared by every folder block in that project |

"Verified" means Forge worked the identity out from the project's settings. It does not mean signed.

### Source note

`src/assembly/block-source-note.ts` records which sources may use a folder or package block's
namespace. The note is an ordinary record in the device trust store, in namespace
`forge/core-block-sources`, under `<project manifest ID or "device">:<namespace>`. It holds a list of
source keys. Record namespaces keep their names, and older builds ignore the note.

- The note is committed before the first write. The first source to write claims an unnoted namespace.
- A source missing from the note is refused for reads and writes with `BLOCK_SOURCE_CHANGED`.
- `block admit` records the source. When the note names another source, it says so, and only a person
  at a terminal can allow the new one; both can then use the records.
- Records without a note stay readable, and reading writes nothing. `block admit` counts them.
- Without `.forge/project.json`, project records can be read but not written. A package can still use
  device-wide records; a folder block can only read them, and only while no note names another source.
- A read of another project follows that project's note. One folder source there admits any folder block.
- The artifact store on this device follows the same note.
- Built-in blocks are not checked. `block remove` keeps the note.

## Checkpoint format

Migration `004_state_checkpoint` reserves eight normalized owner tables; `007_record_checkpoint`
adds live record bodies. `StateOwner.checkpoint(batch)` folds the retained record log into
format 2 checkpoints, committing at most 256 events per transaction. Each header publishes
one complete prefix; interrupted writes resume from the last committed header. Live bodies,
deletion revisions, numeric key reservations and maximum allocation floors survive updates
and deletes. Record, deletion and lease seeds retain each namespace's covered watermark.
Checkpoint headers, tuples and live bodies decode row by row. Initialization and restore verify
checkpoint plus tail, retained allocator authority and deletion floors. Migration `008_record_checkpoint_reader`
makes older writers refuse the store. Format 2 seeds leases and core request witnesses; covered
lease bodies and last sequences must equal event replay before the tail. The writer deletes no events.
Non-current checkpoint formats are refused; cloud v2 still refuses checkpoints without changing its wire format.

`StateOwner` accepts the locked `SqlDatabase` and `ClockPort` ports. `initialize()` is an explicit write; construction and reads do not initialize anything. `client(namespace, actor)` returns a `DeletableStateClient`, with namespace and actor captured. It never exposes a connection.

Trusted constructors may also supply a `RecordFamilyRegistry` or namespace-family policies.
No namespace is enrolled by default. Enrolled keys must match exactly one complete family
pattern, and stored values must pass its compiled admission function. Unknown keys refuse as
`STATE_FAMILY_UNDECLARED`; reads and exports retain existing records. Batch failures and
numbered-write failures roll back records, events, requests and allocation floors together.
Restore admits every candidate record before replacement and again after candidate migration.
Bulk row importers call `assertRecordFamily` inside their transaction before committing rows.

`put` atomically checks the expected revision, checks any lease fence on the owner's clock, writes the record, appends its event, and saves the idempotent result. A reused request ID with different input is refused. Acquisition takes a holder and request ID, without a generation. Renewal, release and fenced writes require the current generation. A device-qualified lease authorizes the same device and session, independently of actor, agent or harness labels. A stored legacy lease without device identity retains actor-plus-session authorization until a holder-checked rewrite records the qualified caller. Renew and release record the current caller's actor and holder labels; reading historical events preserves the identities accepted at that time. Released and expired generations are never reused. A historical acquisition replay cannot revive authority.

`delete(key, { expectRevision, readSet? })` removes an existing active record and appends a `record.deleted@1` event atomically. The event returns the next revision, timestamp and actor. It requires a positive matching revision, checks the same read-set and optional lease fence as `put` inside the transaction, and has no request ID or idempotent replay receipt. A repeated deletion is refused. Bound assembly clients additionally require a declared write effect and refuse acquisition contexts; held contexts fence the named subject, defaulting to the key.

`putNext(prefix, build)` writes the next unused number under a key prefix. A floor record at `allocation:<prefix>`, an ordinary record with its own events, holds the highest number ever allocated. In one transaction the owner reads the floor, builds the record at floor plus one, inserts it at revision 1 and advances the floor, so deleting the highest record never frees its number. An occupied candidate is refused with `INPUT_CONFLICT` and a malformed floor with `INPUT_INVALID`; neither is read as zero. A missing floor is computed once, inside the same lock, from live keys and every matching update or deletion event, plus any higher value left by a deleted floor. Later calls read only the floor and probe the candidate key. Bound clients expose the write but not the floor. `seedNumberFloor` is for restore only and is not on the bound client: after a verified replay (`verifyEventDerivedState` with a namespace and prefix returns the highest number and the highest earlier floor value) it keeps a valid floor that covers them, refuses a malformed or lower one, and otherwise writes the floor and reads it back.

Deleted keys disappear from `get`, `list` and `listRange`; their indexed events and earlier receipts remain. A subsequent `put` or `putMany` uses `expectRevision: 0` to assert current absence, then resumes the historical revision sequence rather than reusing a previous token. Read-set revision 0 likewise asserts current absence. Snapshot validation replays both updates and deletions, checks deletion against an existing record, and reconstructs receipt guards against the active records at that point in history. No schema migration or new table is needed.

The synchronous database adapter rejects nested and asynchronous transaction bodies. Both runtime bindings normalize an absent row to `undefined`. Native driver failures propagate; they are never blindly retried or swallowed.

Writable SQLite connections pin and read back `journal_mode=DELETE` (`memory` for `:memory:`), `synchronous=FULL`, and, on macOS, `fullfsync=ON`; mismatches refuse the connection.

Reviewed first-party registrations supply migrations, table names (prefixed `domain_`), and a review digest. The owner persists each table's namespace and review identity. Outside clients have no registration method. A different registration cannot take over an existing table. The registration API is a trusted assembly boundary; a digest string alone is not code admission.

`export()` asks the storage adapter to create a consistent complete SQLite image using the selected runtime's `VACUUM INTO`. The snapshot keeps its existing records, history, receipts, lease and domain metadata, read from that image, and adds the database image as base64 so JSON transport remains lossless. It also records `eventHighWaterMark` from the same image. Restore requires event sequences exactly 1 through that mark before replaying records, receipts and leases; a missing or invalid mark, a gap, duplicate or truncated history refuses the whole snapshot. Snapshots exported without the mark must be exported again. Binary cells and large integers survive without conversion through INSERT statements.

`restore()` requires an initialized empty store with matching reviewed registrations, schema and known migration versions. The adapter writes an exclusive private temporary file beside the target, fsyncs it, opens it read-only and checks integrity, foreign keys and the owner's schema and identity requirements before touching the live store. The owner releases imported leases in the staged copy while retaining counters and receipts. Final recovery approval runs under the target's SQLite writer lock. A restore fence blocks other adapter handles; handles whose file identity changes must reopen.

The adapter closes the live connection, refuses lingering SQLite sidecars, retains and fsyncs the previous database, checks the staged file's identity and digest, then atomically renames it over the target. It reopens and verifies the replacement before releasing the fence. Failure rolls back to the retained previous file; if rollback itself fails, the store remains closed and fenced. Successful file restores retain `<store>.previous-<random>` for offline recovery; a process interrupted during replacement leaves its `.restore-lock` fence for explicit offline recovery after all connections stop. In-memory handles use the same validated staged image and retain their old connection through verification. POSIX directories are fsynced; Windows uses file fsync and same-directory rename because Node does not expose directory fsync there.

`withState` closes owned handles on success and failure and leaves borrowed handles open. The storage adapter releases partial opens and closes idempotently.

The recovery adapter binds approval to file identity and content, pins open descriptors, retains a separate exclusive private copy, and checks the source, backup, recovery copy and sidecars through the supplied commit verifier. Keep the retained copy for recovery. `hardenPrivatePaths` applies and reads back a protected owner-only Windows ACL through `ProcessPort`; other systems use private file modes. Pass their verifier to `restore` for the final fenced approval check.

`initialize` takes an optional `beforeUpgrade` callback. It runs inside the migration's write transaction, before the first change, only when an existing store has pending migrations; a throw leaves the store unchanged. The device, trust and project stores use it to call `backupUpgrade`, which writes a `VACUUM INTO` image in a private folder next to the store (for a project, inside `.forge/state-backups/`, whose own `.gitignore` is in place first), checks its integrity and row counts, then links it to its final name. The write lock is held throughout, so competing processes make one upgrade and one backup. Report capture, the report sender and usage counting skip their write instead of upgrading.

Filesystem classification is pure over host signals; its adapter rejects recognized cloud and network paths, naming the store path and directing the user to a local unsynced disk. Missing platform probes remain unknown and produce no warning. Cross-filesystem access warns once per process. Hosts should supply drive and mount evidence to `classifyFilesystem` when available.

## Private slots

Migration `011_state_private` adds current JSON slots for trusted state-owner
callers. `getPrivate(namespace, key)` returns the epoch and value, or undefined
when absent. The ordinary bound client has no slot methods. Slots use the
owner's key admission rules and a positive, safe-integer epoch supplied by the
caller. Each encoded JSON body is limited to 256 KiB.

The `removals` option to `putMany` takes an array of `{ key, expectRevision }`
deletions that commit in the same transaction as the entries. Each removal
names a positive revision and a key the batch does not also put; a missing key
or a different current revision is a revision conflict that rolls back the
whole batch.

The `private` option to `putMany` takes an array of `{ key, epoch, value }`
changes. Slot changes commit with the journaled batch and its read-set and lease
checks. A null value deletes the slot. Slot writes generate no events and count
toward retention usage. SQLite secure deletion is enabled for writes that
replace or purge slot bodies.

Database images produced by `export()` and `backup()` contain current slots,
so keep those images private. Restore clears slots in the staged image before
publishing it. Journal replay carries no slot history.

## Namespace retirement

`retireNamespace(namespace, actor)` permanently closes a journaled namespace.
One transaction deletes its live records with normal deletion events, replaces
each earlier update with a `record.retired@1` event carrying `{"retired":true}`,
and records the final sequence in `state_retired`. SQLite secure deletion is
enabled for the rewrite. Existing exports and backups retain their original
history. The operation refuses namespaces with lease history, request receipts,
or checkpoint coverage. With no history, or after successful retirement, it is
a no-op.

Restore checks each tombstone against the ledger and rejects ledger rows without
matching history or with live records. Later checkpoints can fold the retired
history, and their commitments bind the ledger once they cover it.

`namespaceRetirement(namespace)` is an owner-only metadata read. `absent` means
there is no watermark or other namespace history. `live` supplies the watermark
for a namespace with no retirement ledger entry. `retired` supplies the
watermark, the ledger's `throughSequence` and its `at` time. The ledger must
cover the watermark, and the namespace must have no live records. Once the
journal boundary is compacted, the checkpoint supplies its deletion evidence.
A partial checkpoint may retain retirement tombstones. A checkpoint with a
live value makes the status invalid.
`invalid` means the retirement schema is unavailable or the metadata is
inconsistent. It includes any valid watermark, coverage and ledger time the
read could establish. The read uses indexed lookups and returns metadata only.

## Integration and evidence

The compiled modules are present in the tarball. Assembly must add public package subpath exports for the owner and storage adapter; this lane does not own `package.json` or the root entry point. The fixture deliberately imports the installed tarball's compiled modules, never a source checkout.

`test/node-fixtures/state/packed.test.ts` builds, packs once, installs, runs sixteen journeys under the current Node and Bun, then removes individual fixes in the installed copy and requires the corresponding journey to fail. Set `STATE_NODE26` to an additional Node executable to run the third runtime in one invocation. The filesystem counterfactual replaces the linear scan with the old backtracking expression and must time out on the hostile suffix; the normal journey completes.

Initialization rejects unknown applied migration IDs and nonzero schema versions with `NewerStoreError` before executing schema or data writes. Recovery copies fsync their contents and, on POSIX, their parent directory before commit; Windows skips directory fsync because Node does not support it.

Baseline and migrated stores are compared structurally and by complete snapshots. Fault injection places competing calls at transaction entry and moves authority immediately before a fenced transaction. Windows ACL tests modify and verify only disposable files.
