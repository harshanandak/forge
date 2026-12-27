import { ForgeFailure } from "../contract/failure.ts";
import type { SqlDatabase } from "../ports/store.ts";

const STEP_MS = 10;

export function isBusy(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, errcode, errno, message } = error as Record<string, unknown>;
  return (
    code === "SQLITE_BUSY" ||
    errcode === 5 ||
    errno === 5 ||
    (typeof message === "string" && /database is locked/iu.test(message))
  );
}

export async function switchToWal(db: SqlDatabase): Promise<void> {
  const limitMs = Number(db.get("PRAGMA busy_timeout")?.timeout ?? 0);
  const deadline = performance.now() + limitMs;
  db.exec("PRAGMA busy_timeout=0");
  try {
    for (;;) {
      try {
        db.exec("PRAGMA journal_mode=WAL");
        return;
      } catch (error) {
        if (!isBusy(error)) throw error;
      }
      if (performance.now() >= deadline)
        throw new ForgeFailure({
          code: "UNAVAILABLE",
          message:
            "The Serve database is busy in another Forge process; run the command again",
          retry: "safe",
        });
      await new Promise((resolve) => setTimeout(resolve, STEP_MS));
    }
  } finally {
    db.exec(`PRAGMA busy_timeout=${limitMs}`);
  }
}
