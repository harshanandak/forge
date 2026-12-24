# Connected memory

Only an explicit project add publishes a note. Device notes and older project notes remain local.
Use `forge memory show <id> --source shared` for the server copy. Omit `--source shared` to read a local copy with the same id, including offline.
Use `forge memory propose-forget <id> --source shared` to mark the shared note and add `--withdraw true` to clear the mark. Neither action deletes the note. Shared notes have no revisions.
