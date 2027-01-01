# Forge store export

Consumer: the owner of a project, taking a verified backup before a tracker move with `forge store export --out <folder>`.
The command is a core operation, available in a Forge project without enabling any block.

The command never writes to the store. It opens the project store read-only and asks SQLite for a complete image with
`VACUUM INTO`, which reads inside one read transaction, so a concurrent writer cannot tear the copy. The counts
and schema version in `export-info.json`, and the high-water mark in `source.json`, are read from that image, not from the live store. It refuses a
folder that is not empty and never overwrites a file. If a write fails part way, it removes the files it created and nothing else.

The folder gets `backup.sqlite`, `source.json` and `export-info.json`. `source.json` has exactly the four keys the v3 importer reads: `sha256` of the backup, `eventHighWaterMark`, `records` and `at`. `export-info.json` holds `schemaVersion` (the newest migration id), `tables` (row count per data table), `elapsedMs` and `forgeVersion`; nothing reads it. `tools/import-v3.ts` reads the pair directly: `--backup <folder>/backup.sqlite --manifest <folder>/source.json`.

The operation is for a person (`callers: ["human"]`), so it is not an MCP tool. It copies the whole store to disk,
including every record value, which an agent has no need to do.

## Import into a Home

Stop local writers and keep the export private. Register an empty project with the same issue prefix, stop the Home and [back it up](../serve.md#backup-and-restore). From the Forge checkout, preview first.

```sh
bun tools/import-home.ts --from <export-folder> --data-dir <home> --project <project>
```

Review `counts`, `repaired` and `leftBehind`. Issues, comments, links and number floors move over. Memory, local runtime state and request receipts stay behind. Release live claims and export again if needed.

Running with `--apply` creates the Home's lock file even if the import then refuses to proceed. If an interrupted import leaves later runs reporting that the Home was not stopped cleanly, restore the Home backup into an empty folder and import again.

After a successful preview, repeat with `--apply --accept-left-behind <leftBehindSha256>` using the preview hash. Check `ok` and `parity.ok` before starting the Home. To go back, stop the Home, reconcile any new writes and reopen the original local project. Restore the Home backup into an empty directory to recover its prior state.
