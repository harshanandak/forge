# Connected memory

Use `forge memory add --id device/note-3 --expect-revision 1 --verify` to check a local revision without editing or approving it. Verification stays in that store and revision. After 90 days since verification or the last change, a note is marked stale and ranks below equal fresh hits. At 180 days it is archived. Read it by id or search with `includeArchived`. Rules never age.

For a new local fact, send subject and predicate together. The same pair in the same scope replaces the earlier fact. Rules and shared notes cannot use these fields. Editing or moving a fact drops the pair and exports omit it.

Only an explicit project add publishes a note. Device notes and older project notes remain local.
Use `forge memory show <id> --source shared` for the server copy. Omit `--source shared` to read a local copy with the same id, including offline.
Use `forge memory propose-forget <id> --source shared` to mark the shared note and add `--withdraw true` to clear the mark. Neither action deletes the note. Shared notes have no revisions.

A plain search stays on this device. Pass `next` as `cursor` with the same query, level, projects, scope, tag and trust to read the next page; any other search is refused, and only `limit` may change. Use `forge memory search <query> --source all` to search shared and local notes together; this sends the query to the server.

That search reads up to 50 shared matches in server order, then the device and older project notes in local relevance order. Each hit has a source of `shared`, `device` or `local`. Identical project ids and text count once. Different texts with the same id remain separate, and so does a local note with a pending proposal. Pass `next` as `cursor` with `--source all` and unchanged filters. If the shared matches changed in between, the search asks you to start again. The server has no cursor past its first 50 matches. Narrow the query when warned. It refuses level, trust and projects.

If the server cannot answer, search returns local hits with a warning. Later pages of that search stay local; search again without a cursor after reconnecting.

Use `forge memory projects` to find ids for cross-project searches. Pass the name-and-id value `next` as `--cursor` for another page of up to eight projects. Use the id when names repeat. A missing, replaced, unreadable, corrupt or busy store shows `reachable: false`. After moving a project, its next project memory write updates the registration.

## Session rules

Only the owner at a terminal can activate a `rule` note. This tag is always protected, even with custom owner tags. Local notes and edits are current immediately. When an agent asks for the rule tag on ordinary evidence, Forge saves the evidence without that tag. Exact repeats in the same scope return the existing id. Similar notes appear as up to three fenced first lines with ids and scopes; read them with `forge memory show <id>`. `forge memory proposals` and `forge memory accept` are only for waiting rules: review waiting rules with `forge memory proposals`, or inspect an older unconfirmed rule with `forge memory show <id>`. Run `forge memory accept --input '{"items":[{"id":"device/note-1","revision":1,"text":"Use the release checklist."}]}'` with the actual waiting rule and any changes shown. Check the text, tags, scope and expiry and type the code. Use individual moves for rules. Forget and undo also require a code.

Session start omits unconfirmed or changed rules. Topic tags do not attach notes. A relayed quote, MCP, import, restore or cloud write cannot grant rule authority. This protects against mistaken or misled CLI and MCP agents running as the owner. It assumes a genuine terminal and does not cover malware that edits local files or simulates a terminal.

### When Forge refuses a note

Forge checks new notes, edits and shared notes before saving or sending them. If a field looks like a secret, save the variable name (for example, `GITHUB_TOKEN`) and omit the value. For a false match, rephrase the field or replace the example with a variable name. Emails and phone numbers are allowed. Shorten notes whose combined fields exceed 100,000 characters. Restore skips flagged notes and reports their IDs. Remove the flagged values from the export before retrying those notes.

## Upgrade waiting notes

Run `forge memory convert --preview` for counts, then `forge memory convert --json`. Repeat with `--level project` for the local project. To restore, stop Forge first. Everything written after the backup is lost. Run the Node command in `snapshot.restore`. If a shell could expand either path, Forge returns instructions instead. Use Node’s SQLite backup API to copy `snapshot.path` to `snapshot.store` after checking the backup, then check the restored store. Shared homes are outside this conversion.

Until you run `forge memory convert --confirm-rules` at a terminal, unchanged active rules recorded before the first ordinary write or after the conversion snapshot can still influence sessions without proof of your approval. This includes any unsafe rule already present then. Repeat for the local project with `--level project`. Review the full list and type one code. Use `--leave-out '["device/note-2"]'` to exclude rules by ID. The device keeps this decision outside the database. Anyone with direct access to your account can change those files. Older Forge versions ignore this decision and may drop approval fields when editing notes.
