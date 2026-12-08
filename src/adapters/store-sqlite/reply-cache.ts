import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import type { ReplyCache, ReplyCacheKey } from "../../ports/reply-cache.ts";
import {
  ensurePrivateDirectory,
  removeDurable,
  reservePrivateFile,
} from "./file-ops.ts";
import { privateEntry } from "./private-files.ts";
import { loadBinding } from "./index.ts";

const SCHEMA_VERSION = 2;
const BUSY_TIMEOUT_MS = 250;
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

export function replyCachePath(home: string, key: ReplyCacheKey): string {
  const digest = createHash("sha256")
    .update(`${key.origin}|${key.identity}|${key.project}`)
    .digest("hex")
    .slice(0, 32);
  return join(home, ".forge", "cache", "cloud", `${digest}.sqlite`);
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

function openWrapped(db: Binding): ReplyCache {
  const readStatement = db.prepare(
    "SELECT result, fetched_at FROM replies WHERE op = ? AND input = ?",
  );
  const writeStatement = db.prepare(
    "INSERT OR REPLACE INTO replies (op, input, result, fetched_at) VALUES (?, ?, ?, ?)",
  );
  const dropOperation = db.prepare("DELETE FROM replies WHERE op = ?");
  const bumpInvalidations = db.prepare(
    "UPDATE meta SET value = value + 1 WHERE name = 'invalidations'",
  );
  const readInvalidations = db.prepare(
    "SELECT value FROM meta WHERE name = 'invalidations'",
  );
  let closed = false;
  const open = () => {
    if (closed) throw new Error("Reply cache is closed");
  };
  return {
    read(op, input) {
      open();
      const row = readStatement.get(op, input) as
        { result?: unknown; fetched_at?: unknown } | null | undefined;
      if (row === undefined || row === null) return undefined;
      if (typeof row.result !== "string")
        throw new Error("Reply cache row is corrupt");
      const fetchedAt = Number(row.fetched_at);
      if (!Number.isFinite(fetchedAt) || fetchedAt < 0) return undefined;
      return { result: row.result, fetchedAt };
    },
    write(op, input, result, fetchedAt) {
      open();
      writeStatement.run(op, input, result, fetchedAt);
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
          dropOperation.run(op);
        } catch (error) {
          failure ??=
            error instanceof Error
              ? error
              : new Error("Reply cache invalidation failed");
        }
      }
      if (failure !== undefined) throw failure;
    },
    clear() {
      open();
      db.exec("DELETE FROM replies");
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
    close() {
      if (closed) return;
      closed = true;
      for (const statement of [
        readStatement,
        writeStatement,
        dropOperation,
        bumpInvalidations,
        readInvalidations,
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
        "CREATE TABLE IF NOT EXISTS replies (op TEXT NOT NULL, input TEXT NOT NULL, result TEXT NOT NULL, fetched_at INTEGER NOT NULL, PRIMARY KEY (op, input))",
      );
      db.exec(
        "CREATE TABLE IF NOT EXISTS meta (name TEXT NOT NULL PRIMARY KEY, value INTEGER NOT NULL)",
      );
      db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
    } else if (version !== SCHEMA_VERSION)
      throw new RebuildRequired("Reply cache schema version mismatch");
    db.exec(
      "INSERT OR IGNORE INTO meta (name, value) VALUES ('invalidations', 0)",
    );
    const probe = db.prepare("SELECT result, fetched_at FROM replies LIMIT 0");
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
  home: string,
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

function rebuildable(error: unknown): boolean {
  if (error instanceof RebuildRequired) return true;
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && REBUILD_CODES.has(code);
}
