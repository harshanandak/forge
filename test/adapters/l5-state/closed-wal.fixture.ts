import { rmSync, statSync } from "node:fs";

export function closeWithoutSidecars(
  path: string,
  db: { exec(sql: string): unknown; close(throwOnError?: boolean): void },
) {
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    if (statSync(path + "-wal").size !== 0)
      throw new Error("WAL checkpoint did not truncate the log");
  } finally {
    db.close(true);
  }
  rmSync(path + "-wal", { force: true });
  rmSync(path + "-shm", { force: true });
}
