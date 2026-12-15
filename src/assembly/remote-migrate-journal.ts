import { nodeConfigFiles } from "../adapters/fs/index.ts";
import type {
  RemoteMigrationJournal,
  RemoteMigrationJournalEntry,
} from "./remote-migrate.ts";

export const MIGRATION_JOURNAL_PATH = ".forge/remote-migrate.json";
const JOURNAL_LIMIT = 4_096;

export function migrationJournal(root: string): RemoteMigrationJournal {
  return {
    read() {
      const bytes = nodeConfigFiles(root).read(
        MIGRATION_JOURNAL_PATH,
        JOURNAL_LIMIT,
      );
      if (bytes === undefined) return undefined;
      try {
        return JSON.parse(
          new TextDecoder().decode(bytes),
        ) as RemoteMigrationJournalEntry;
      } catch {
        return undefined;
      }
    },
    write(entry) {
      nodeConfigFiles(root).write(
        MIGRATION_JOURNAL_PATH,
        new TextEncoder().encode(`${JSON.stringify(entry, null, 2)}\n`),
      );
    },
  };
}

export function removeMigrationJournal(root: string): void {
  const files = nodeConfigFiles(root);
  const bytes = files.read(MIGRATION_JOURNAL_PATH, JOURNAL_LIMIT);
  if (bytes !== undefined) files.remove(MIGRATION_JOURNAL_PATH, bytes);
}
