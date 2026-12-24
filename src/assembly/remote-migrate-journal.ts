import {
  createPrivateDirectory,
  syncParentDirectory,
  writePrivateTextAtomic,
  type DurableWriteFn,
} from "../adapters/fs/durable-io.ts";
import { entryKind, nodeConfigFiles, resolveIn } from "../adapters/fs/index.ts";
import type {
  RemoteMigrationJournal,
  RemoteMigrationJournalEntry,
} from "./remote-migrate.ts";

export const MIGRATION_JOURNAL_PATH = ".forge/remote-migrate.json";
const JOURNAL_LIMIT = 4_096;

function journalFile(root: string): string {
  const directory = resolveIn(root, ".forge", "refuse");
  try {
    createPrivateDirectory(directory);
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== "EEXIST" ||
      entryKind(root, ".forge") !== "directory"
    )
      throw error;
    syncParentDirectory(directory);
  }
  return resolveIn(root, MIGRATION_JOURNAL_PATH, "refuse");
}

export function migrationJournal(
  root: string,
  write?: DurableWriteFn,
): RemoteMigrationJournal {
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
      writePrivateTextAtomic(
        journalFile(root),
        `${JSON.stringify(entry, null, 2)}\n`,
        write,
      );
    },
    remove: () => removeMigrationJournal(root),
  };
}

export function removeMigrationJournal(root: string): void {
  try {
    const files = nodeConfigFiles(root);
    const bytes = files.read(MIGRATION_JOURNAL_PATH, JOURNAL_LIMIT);
    if (bytes !== undefined) files.remove(MIGRATION_JOURNAL_PATH, bytes);
  } catch {
    return;
  }
}
