import type { PrivateLocation } from "../../ports/device-files.ts";
import { createHash, randomInt } from "node:crypto";
import { dirname, join } from "node:path";
import type {
  ReplyCache,
  ReplyCacheKey,
  ReplyCacheRow,
} from "../../ports/reply-cache.ts";
import {
  ensurePrivateDirectory,
  removeDurable,
  reservePrivateFile,
} from "./file-ops.ts";
import { privateEntry } from "./private-files.ts";
import { loadBinding } from "./index.ts";

export const SCHEMA_VERSION = 3;
export const READ_THROTTLE_MS = 500;
const BUSY_TIMEOUT_MS = 250;
const COUNTER_SEED_MAX = 2 ** 31;
const REBUILD_CODES: ReadonlySet<string> = new Set([
  "SQLITE_CORRUPT",
  "SQLITE_NOTADB",
]);

class RebuildRequired extends Error {}

class PrivacyRefused extends Error {}

export interface ReplyCacheSecurity {
  directory(path: string, created?: boolean): void;
  file(path: string): void;
}

const cacheFolder = (home: PrivateLocation): string =>
  typeof home === "string"
    ? join(home, ".forge", "cache", "cloud")
    : join(home.deviceRoot, "cache", "cloud");

export function replyCacheRefresherLockPath(
  home: PrivateLocation,
  key: ReplyCacheKey,
): string {
  return `${replyCachePath(home, key)}.refresher.lock`;
}

export function replyCacheOriginRefresherLockPath(
  home: PrivateLocation,
  origin: string,
): string {
  const digest = createHash("sha256")
    .update(`${SCHEMA_VERSION}|${origin}`)
    .digest("hex")
    .slice(0, 32);
  return join(cacheFolder(home), `${digest}.sqlite.origin.refresher.lock`);
}

export function replyCachePath(
  home: PrivateLocation,
  key: ReplyCacheKey,
): string {
  const digest = createHash("sha256")
    .update(`${SCHEMA_VERSION}|${key.origin}|${key.identity}|${key.project}`)
    .digest("hex")
    .slice(0, 32);
  return join(cacheFolder(home), `${digest}.sqlite`);
}

const SIDECAR_SUFFIXES: readonly string[] = ["-wal", "-shm"];

function dropFiles(path: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"])
    removeDurable(path + suffix, { force: true });
}

function guardedEntry(path: string, directory: boolean): boolean {
  try {
    return privateEntry(path, directory);
  } catch (error) {
    throw new PrivacyRefused(
      error instanceof Error
        ? error.message
        : "Reply cache privacy check failed",
    );
  }
}

type Binding = ReturnType<Awaited<ReturnType<typeof loadBinding>>>;

function scalar(db: Binding, sql: string): unknown {
  const statement = db.prepare(sql);
  try {
    const row = statement.get() as Record<string, unknown> | null | undefined;
    if (row === undefined || row === null) return undefined;
    return Object.values(row)[0];
  } finally {
    statement.finalize?.();
  }
}

const REPLACE_REPLY =
  "(excluded.fetched_at >= replies.fetched_at OR (excluded.read_at > 0 AND replies.fetched_at > excluded.read_at))";

function openWrapped(db: Binding): ReplyCache {
  const readStatement = db.prepare(
    "SELECT result, fetched_at FROM replies WHERE op = ? AND input = ?",
  );
  const markReadStatement = db.prepare(
    `UPDATE replies SET read_at = ? WHERE op = ? AND input = ? AND read_at < ? - ${READ_THROTTLE_MS}`,
  );
  const writeStatement = db.prepare(
    `INSERT INTO replies (op, input, result, fetched_at, read_at) SELECT ?, ?, ?, ?, ? WHERE (SELECT value FROM meta WHERE name = 'invalidations') = ? ON CONFLICT (op, input) DO UPDATE SET result = CASE WHEN ${REPLACE_REPLY} THEN excluded.result ELSE replies.result END, fetched_at = CASE WHEN ${REPLACE_REPLY} THEN excluded.fetched_at ELSE replies.fetched_at END, read_at = max(replies.read_at, excluded.read_at) WHERE ${REPLACE_REPLY} OR excluded.read_at > replies.read_at`,
  );
  const confirmStatement = db.prepare(
    "UPDATE replies SET fetched_at = ? WHERE op = ? AND input = ? AND fetched_at = ?",
  );
  const lastReadStatement = db.prepare(
    "SELECT max(read_at) AS latest FROM replies",
  );
  const staleOperation = db.prepare(
    "UPDATE replies SET fetched_at = 0 WHERE op = ?",
  );
  const bumpInvalidations = db.prepare(
    "UPDATE meta SET value = value + 1 WHERE name = 'invalidations'",
  );
  const readInvalidations = db.prepare(
    "SELECT value FROM meta WHERE name = 'invalidations'",
  );
  const readMetaStatement = db.prepare("SELECT value FROM meta WHERE name = ?");
  const writeMetaStatement = db.prepare(
    "INSERT INTO meta (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value",
  );
  const markRead = (op: string, input: string, readAt: number): void => {
    try {
      markReadStatement.run(readAt, op, input, readAt);
    } catch (error) {
      void error;
    }
  };
  let closed = false;
  const open = () => {
    if (closed) throw new Error("Reply cache is closed");
  };
  return {
    read(op, input, readAt) {
      open();
      const row = readStatement.get(op, input) as
        { result?: unknown; fetched_at?: unknown } | null | undefined;
      if (row === undefined || row === null) return undefined;
      if (typeof row.result !== "string")
        throw new Error("Reply cache row is corrupt");
      const fetchedAt = Number(row.fetched_at);
      if (!Number.isFinite(fetchedAt) || fetchedAt < 0) return undefined;
      markRead(op, input, readAt);
      return { result: row.result, fetchedAt };
    },
    write(op, input, result, fetchedAt, readAt, invalidations) {
      open();
      return (
        writeStatement.run(op, input, result, fetchedAt, readAt, invalidations)
          .changes > 0
      );
    },
    confirm(op, input, fetchedAt, confirmedAt) {
      open();
      return (
        confirmStatement.run(confirmedAt, op, input, fetchedAt).changes > 0
      );
    },
    hot(since, limit, ops) {
      open();
      if (ops.length === 0 || limit <= 0) return [];
      const marks = ops.map(() => "?").join(", ");
      const hotStatement = db.prepare(
        `SELECT op, input, result, fetched_at, read_at FROM replies WHERE read_at >= ? AND op IN (${marks}) ORDER BY read_at DESC LIMIT ?`,
      );
      try {
        const rows = hotStatement.all(since, ...ops, limit) as readonly Record<
          string,
          unknown
        >[];
        return rows.map(hotRow);
      } finally {
        hotStatement.finalize?.();
      }
    },
    lastRead() {
      open();
      const row = lastReadStatement.get() as
        { latest?: unknown } | null | undefined;
      const latest = Number(row?.latest);
      return Number.isFinite(latest) && latest > 0 ? latest : 0;
    },
    invalidate(ops) {
      open();
      db.exec("BEGIN IMMEDIATE");
      try {
        bumpInvalidations.run();
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      let failure: Error | undefined;
      for (const op of ops) {
        try {
          staleOperation.run(op);
        } catch (error) {
          failure ??=
            error instanceof Error
              ? error
              : new Error("Reply cache invalidation failed");
        }
      }
      if (failure !== undefined) throw failure;
    },
    clear(reason) {
      open();
      db.exec("BEGIN IMMEDIATE");
      try {
        if (reason === "revoked") bumpInvalidations.run();
        db.exec("DELETE FROM replies; COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    invalidations() {
      open();
      const row = readInvalidations.get() as
        { value?: unknown } | null | undefined;
      const value = Number(row?.value);
      if (!Number.isFinite(value))
        throw new Error("Reply cache counter is corrupt");
      return value;
    },
    readMeta(name) {
      open();
      const row = readMetaStatement.get(name) as
        { value?: unknown } | null | undefined;
      const value = Number(row?.value);
      return Number.isFinite(value) ? value : undefined;
    },
    writeMeta(name, value) {
      open();
      writeMetaStatement.run(name, value);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const statement of [
        readStatement,
        markReadStatement,
        writeStatement,
        confirmStatement,
        lastReadStatement,
        staleOperation,
        bumpInvalidations,
        readInvalidations,
        readMetaStatement,
        writeMetaStatement,
      ])
        statement.finalize?.();
      db.close();
    },
  };
}

async function openOnce(
  path: string,
  security: ReplyCacheSecurity | undefined,
): Promise<ReplyCache> {
  const replica = dirname(path);
  const cloud = dirname(replica);
  ensurePrivateDirectory(replica);
  for (const directory of [dirname(cloud), cloud, replica])
    if (!guardedEntry(directory, true))
      throw new PrivacyRefused("Reply cache directory is missing");
  security?.directory(cloud);
  security?.directory(replica);
  if (!guardedEntry(path, false)) {
    try {
      reservePrivateFile(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  for (const suffix of SIDECAR_SUFFIXES) guardedEntry(path + suffix, false);
  guardedEntry(path, false);
  security?.file(path);
  const connect = await loadBinding();
  const db = connect(path, false);
  try {
    db.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`);
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("PRAGMA synchronous=NORMAL");
    if (String(scalar(db, "PRAGMA journal_mode")).toLowerCase() !== "wal")
      throw new Error("Reply cache journal mode did not take");
    if (Number(scalar(db, "PRAGMA synchronous")) !== 1)
      throw new Error("Reply cache synchronous mode did not take");
    if (Number(scalar(db, "PRAGMA busy_timeout")) !== BUSY_TIMEOUT_MS)
      throw new Error("Reply cache busy timeout did not take");
    const version = Number(scalar(db, "PRAGMA user_version"));
    if (version === 0) {
      db.exec(
        "CREATE TABLE IF NOT EXISTS replies (op TEXT NOT NULL, input TEXT NOT NULL, result TEXT NOT NULL, fetched_at INTEGER NOT NULL, read_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (op, input))",
      );
      db.exec(
        "CREATE TABLE IF NOT EXISTS meta (name TEXT NOT NULL PRIMARY KEY, value INTEGER NOT NULL)",
      );
      db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
    } else if (version !== SCHEMA_VERSION)
      throw new RebuildRequired("Reply cache schema version mismatch");
    const seedToken = db.prepare(
      "INSERT OR IGNORE INTO meta (name, value) VALUES ('invalidations', ?)",
    );
    try {
      seedToken.run(randomInt(1, COUNTER_SEED_MAX));
    } finally {
      seedToken.finalize?.();
    }
    const probe = db.prepare(
      "SELECT result, fetched_at, read_at FROM replies LIMIT 0",
    );
    probe.finalize?.();
    return openWrapped(db);
  } catch (error) {
    try {
      db.close();
    } catch (closeError) {
      void closeError;
    }
    throw error;
  }
}

export async function openReplyCache(
  home: PrivateLocation,
  key: ReplyCacheKey,
  security?: ReplyCacheSecurity,
  create: boolean = true,
): Promise<ReplyCache | undefined> {
  const path = replyCachePath(home, key);
  if (!create && !guardedEntry(path, false)) return undefined;
  try {
    return await openOnce(path, security);
  } catch (first) {
    if (!rebuildable(first)) throw first;
    dropFiles(path);
    return await openOnce(path, security);
  }
}

function hotRow(row: Record<string, unknown>): ReplyCacheRow {
  return {
    op: String(row.op),
    input: String(row.input),
    result: String(row.result),
    fetchedAt: Number(row.fetched_at),
    readAt: Number(row.read_at),
  };
}

function rebuildable(error: unknown): boolean {
  if (error instanceof RebuildRequired) return true;
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && REBUILD_CODES.has(code);
}
