# Connected memory

Only an explicit project add publishes a note. Device notes and older project notes remain local.
The server refuses a shared note that repeats another in its scope, and names shared notes on the same topic. Pass their ids in `coexistsWith` with a one-line `reason` to keep both. An older server cannot check: the note is saved with a `SHARED_NOTES_UNCHECKED` warning.
Add `--dry-run` to a shared add to run the same checks without saving. An older server refuses it.
Use `forge memory show <id> --source shared` for the server copy. Omit `--source shared` to read a local copy with the same id, including offline.
Use `forge memory propose-forget <id> --source shared` to mark the shared note and add `--withdraw true` to clear the mark. Neither action deletes the note. Shared notes have no revisions.

A plain search stays on this device. Pass `next` as `cursor` with the same query, level, projects, scope, tag and trust to read the next page; any other search is refused, and only `limit` may change. Use `forge memory search <query> --source all` to search shared and local notes together; this sends the query to the server.

That search reads up to 50 shared matches in server order, then the device and older project notes in local relevance order. Each hit has a source of `shared`, `device` or `local`. Identical project ids and text count once. Different texts with the same id remain separate, and so does a local note with a pending proposal. Pass `next` as `cursor` with `--source all` and unchanged filters. If the shared matches changed in between, the search asks you to start again. The server has no cursor past its first 50 matches. Narrow the query when warned. It refuses level, trust and projects.

If the server cannot answer, search returns local hits with a warning. Later pages of that search stay local; search again without a cursor after reconnecting.

Use `forge memory projects` to find ids for cross-project searches. Pass the name-and-id value `next` as `--cursor` for another page of up to eight projects. Use the id when names repeat. A missing, replaced, unreadable, corrupt or busy store shows `reachable: false`. After moving a project, its next project memory write updates the registration.
