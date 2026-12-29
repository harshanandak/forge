# Report command ownership

Forge reserves configured report nouns before it probes block sources. When a
configured block loses its source, the reservation lets the catalog report the
block's existing error and point to `config.show`. Command execution still
requires a captured, admitted block.

The installed report command is available by default with valid or absent project
configuration. Repair invalid configuration before using the default command.
The filing policy requires built-in provenance,
block id `forge/report`, and the declared operation `report.create`. A rename or
CLI alias changes how to reach a command and carries no filing privileges.

## Agent habit

- If Forge fails, is wrong or confusing, or lacks a capability, file `report.create` once per distinct problem, then continue.
- If Forge cannot run, append one v1 JSONL line to `<deviceRoot>/report-fallback.jsonl`.

## Occurrences

The block takes one nonblank line of up to 4,096 characters and an optional
kind (bug, wrong, suggest, or missing). The default kind is bug. Forge applies
best-effort redaction to the whole line before fingerprinting and stores up to
300 Unicode code points of that line in device state. Omit secrets from reports.

Named secrets include password, passwd, secret, credential, token, access token,
API key, secret key, private key, and secret access key. Names are case-insensitive.
Compound names accept spaces, underscores, hyphens, or joined forms such as
`apiKey`. An underscore prefix such as `db_password` is supported.
Forge masks values in assignments with `=` or `:`, flags, and expressions with
`is` or `was`. Plain token prose stays intact unless a value has a credential shape.

For the summary, other masks cover quoted and pasted text, authorization forms, host labels,
paths, JWT shapes, and known prefixes such as `fct_`, `gh[p,s,o,u,r]_`,
`github_pat_`, `sk-`, `xox[a,b,c,p,r,s]-`, `rk_live_`, `AKIA`, and `AIza`.
Arbitrary unlabeled strings, recursive percent encoding, and base64-encoded
content are outside this contract. Keep key material out of reports.

Optional `intent`, `friction`, `workaround` and `operation` accept multiline
detail. Only `report show` returns these fields. Paths may remain in detail.
Secret and host label masks still apply. Private key blocks in detail are masked
through the matching end marker or the end of the field. A summary-only repeat
keeps saved detail. Supplying any detail field replaces the entire set.
Detail never changes the summary fingerprint. Limits are 8,192 Unicode code points
per field and 16,384 combined, checked before and after masking. Filing with
detail also checks a shared device budget of 1,048,576 code points across
current report details. Reports filed at the same moment can each pass that check
once, so the total can end slightly above it. History and bundles are separate from that budget.

Repeated fingerprints increment one record with a revision check. The record
keeps its original first-seen time and a last-seen time that never moves
backward. The reply contains the fingerprint, count, and unpromoted status.

## JSONL fallback

When Forge cannot start, append one line per problem to `report-fallback.jsonl` in the device root: `{"v":1,"id":"<uuid>","ts":"<iso>","op":"…","code":"…","kind":"bug|missing","message":"<one line ≤4096>"}`.
The next start renames it to `.ingesting-<pid>` and ingests up to 256 KiB/1000 lines through the same redaction and fingerprinting with the auto cap, quarantines malformed lines to `report-fallback.jsonl.bad`, and defers a partial last line. Ingest never blocks startup.

## Device state

Built-in reports are stored in the device namespace `~builtin/forge-report-v1`.
A path or package copy must use its own block id: `forge/report` is refused there. Its
state handlers use that id's namespace and cannot access the built-in filing host.
Existing rows in the former `forge/report` namespace are left in place.

Report context records the Forge version, operating system, and whether filing
used the CLI or MCP. The stored summary is redacted before it is clipped. File
a short description and keep private details out of the message.

## Debug setup

Device reports default to local. Use `forge report configure --level debug`
and relay the owner's reply to Forge's approval request. Use `--level local`
with the same approval process to disable debug. To pin a registered local
tracker, pass its registered store ID as `tracker`. To link a report, pass its
`fingerprint` and the existing issue ID as `issue`. Changing trackers
clears the previous links. Send relayed approval as part of `--input` JSON with
the same configuration arguments. The receipt carries the saved level and
revision. Configure stores the setting and links for later diagnostic capture
and delivery. MCP requires explicit exposure and write access.
The next debug occurrence can post to the approved local issue. Filing succeeds
independently. Later filings can verify a lost acknowledgement without retrying.

Use `forge report show <fingerprint> --bundle` for the current bundle, brief and delivery status.
Local-only occurrences return `bundle: null`. The same redaction limits apply. Explicit exposure enables read-only MCP. With debug level and a pinned tracker, `forge report promote <fingerprint>` creates one issue carrying the fingerprint, count and redacted summary, or returns the existing linked issue; no extra approval, later hits raise only the store count, and MCP needs explicit exposure.

## Field report sharing

Sharing starts off. In your own terminal, run `forge report share on` and
type the fresh code after reading what Forge records and where it goes. Consent
migrated from the retired v1 store reads as `reconfirm` until you confirm
again. MCP and relayed replies cannot enable sharing. Code running as your OS
user can still control a terminal or alter local state.

Forge retires the v1 consent store before a validated report write; a report
still files when that migration fails. While retirement is blocked,
`forge report sharing` reports `migration-blocked` and sharing stays off.
Repair the blocking legacy lease, receipt, or checkpoint history, then retry
migration with a validated report write; reads never repair it.

Use `forge report share off` with owner approval to revoke consent and discard
pending observations and the private consent secret in one write. You can relay
that approval.
`forge report sharing` shows when and how you confirmed, along with suppression.
`forge report preview` shows the exact JSON bytes for the oldest eligible
UTC day and their byte count. Without an eligible payload it shows a labeled
example. A nonempty `DO_NOT_TRACK` other than `0` suppresses capture and
preview until cleared; `FORGE_NO_TELEMETRY` suppresses the same way. While
sharing is on, each dispatched block operation that declares a write effect
adds one count for its UTC day; read operations are never counted and stay
write-free. Built-in operation names are recorded as declared, and every other operation
counts only as `other`. Counts carry no arguments, ids, paths, or timing, are
bounded per day, ride that day's batch as its `usage` object in preview and
in the frozen sender bytes, and are discarded with the pending observations
when sharing is turned off. Sharing captures only future filings and uses fixed
public lines. Capture keeps every still-sendable closed day; when seven occupy
the day capacity, today's optional count is skipped instead of evicting the
oldest. An epoch-bound clock floor survives a drained queue, so backward time
suppresses capture until the UTC day catches up. The v1 batch's `installId`
is derived from a private per-consent secret and the batch day's 30-day window,
counted from the UTC day of consent.
Storage retains the secret and daily counts. Preview contains the derived ID.
A separate HMAC key from the same consent secret and window protects each
shared fingerprint. Local filing and `report show` use the local fingerprint. Production delivery is inactive while the origin is the `.invalid` placeholder.

CLI stdout is a result envelope. When `result.body` is a string, extract it
and write it as UTF-8 without a trailing newline. The resulting byte length
equals `result.byteCount`. A null body means no payload is available.
