import type { SqlDatabase } from "../../src/ports/store.ts";

export const FEEDBACK_BUCKET_TABLE = "domain_cloud_feedback_attempts";
export const FEEDBACK_BUCKET_CAP = 20;
export const FEEDBACK_BUCKET_WINDOW_MS = 3_600_000;

export function feedbackBucketTake(
  db: SqlDatabase,
  subject: string,
  now: number,
): boolean {
  return db.transaction(() => {
    db.exec(
      `CREATE TABLE IF NOT EXISTS ${FEEDBACK_BUCKET_TABLE} (bucket TEXT PRIMARY KEY, count INTEGER NOT NULL, reset_at INTEGER NOT NULL)`,
    );
    db.run(`DELETE FROM ${FEEDBACK_BUCKET_TABLE} WHERE reset_at<=?`, [now]);
    const windowStart =
      Math.floor(now / FEEDBACK_BUCKET_WINDOW_MS) * FEEDBACK_BUCKET_WINDOW_MS;
    const bucket = `${subject}\u0000${windowStart}`;
    const row = db.get(
      `SELECT count FROM ${FEEDBACK_BUCKET_TABLE} WHERE bucket=?`,
      [bucket],
    );
    if (row !== undefined && Number(row.count) >= FEEDBACK_BUCKET_CAP)
      return false;
    db.run(
      `INSERT INTO ${FEEDBACK_BUCKET_TABLE} (bucket, count, reset_at) VALUES (?, 1, ?) ON CONFLICT(bucket) DO UPDATE SET count=count+1`,
      [bucket, windowStart + FEEDBACK_BUCKET_WINDOW_MS],
    );
    return true;
  });
}
