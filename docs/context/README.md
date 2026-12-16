---
id: context-docs
kind: doc
title: Context Docs
status: active
classification: public
updated: 2026-12-11
---

# Context Docs

Context Docs are Markdown files with YAML frontmatter kept in git under
`docs/context/`. Humans review, diff and blame them like any other file. A
small pure library indexes them and builds an orient packet for a work item:
the docs linked to that item, in a stable order, within a size bound.

## Frontmatter

Every file starts with a `---` fence. The schema is
`schemas/context-doc.json`:

```yaml
---
id: queue-retry-decision
kind: decision
title: Retry the queue drain once
status: active
classification: internal
links: [forge-2728, queue-overview]
updated: 2026-12-11
---
```

- `id` is stable and unique across `docs/context/`; letters, digits, `.`,
  `_` and `-` only. Renaming a file keeps the id; changing the id breaks
  every link to it.
- `kind` is one of `doc` (explanation), `decision` (a recorded choice),
  `spec` (reference), `runbook` (how-to) or `memory` (short-lived notes).
- `status` is a free lifecycle label such as `draft`, `active`,
  `superseded` or `archived`.
- `classification` is `public`, `team`, `internal` (the default) or
  `secret-denied`. A `secret-denied` doc is excluded from the index and
  from every orient packet.
- `links` lists ids this doc relates to: work-item ids, doc ids, or both.
  Block lists (`- item` lines) and inline lists (`[a, b]`) both work.
- `updated` is an ISO 8601 date or date-time.

Unknown fields are ignored, so a doc can carry extra metadata for other
tools. Files without valid frontmatter are skipped with a diagnostic; they
never fail a scan. A duplicate `id` keeps the first file in path order and
reports the rest. Line endings may be LF or CRLF.

## Library

`src/blocks/work/context-docs/` is a pure library with no CLI operation:

- `scanContextDocs(reader, root)` walks Markdown files under a root with a
  bounded depth, file count and file size (defaults: depth 4, 5000 files,
  1 MiB). The reader is the project-files contract (`list`, `read`,
  `isDirectory` over project-relative paths), so the same scan runs over a
  real folder or an in-memory tree; a missing root lists empty.
- `buildContextIndex(sources)` builds the same in-memory index from
  `{ path, text }` entries, which is how tests and future sync code feed it.
- `buildOrientPacket(index, issue)` returns the linked entries (decisions,
  then runbooks, specs, docs, memory; id order inside a kind), capped at
  20 entries by default. `formatOrientPacket(packet)` renders Markdown.
- `formatContextUri(kind, id)` and `parseContextUri(uri)` map to and from
  `forge-context://<kind>/<id>` resource URIs. Over MCP they are served
  beside `skill://` resources: `resources/list` and `resources/read`
  expose each indexed doc, `resources/templates/list` advertises
  `forge-context://orient/{issue}`, reading it returns the orient packet
  for that item, and a `secret-denied` doc never appears. This resource reads
  files only, so it matches just the id spelling in its address;
  `forge issue orient` also finds docs that use an earlier prefix.

Diagnostics (`missing-frontmatter`, `invalid-frontmatter`,
`duplicate-id`, `secret-denied`, `unreadable`, `too-large`, `scan-limit`)
are returned alongside the index; a bad doc never throws.
