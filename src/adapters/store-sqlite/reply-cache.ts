import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ReplyCache, ReplyCacheKey } from "../../ports/reply-cache.ts";
import {
  createPrivateFile,
  ensurePrivateDirectory,
  removeDurable,
} from "./file-ops.ts";
import { loadBinding } from "./index.ts";

const SCHEMA_VERSION = 1;
const BUSY_TIMEOUT_MS = 5000;

export interface ReplyCacheSecurity {
  directory(path: string, created?: boolean): void;
  file(path: string): void;
}

export function replyCachePath(home: string, key: ReplyCacheKey): string {
  const digest = createHash("sha256")
    .update(`${key.origin}|${key.identity}|${key.project}`)
    .digest("hex")
    .slice(0, 32);
  return join(home, ".forge", "cloud", "replica", `${digest}.sqlite`);
}

function verifyEntry(path: string, directory: boolean): void {
  const info = lstatSync(path);
  const plain = directory
    ? info.isDirectory()
    : info.isFile() && info.nlink === 1;
  if (!plain || info.isSymbolicLink())
    throw new Error("Reply cache entry is not a plain guarded path");
  if (process.platform === "win32") return;
  const uid = process.getuid?.();
  if (uid !== undefined && info.uid !== uid)
    throw new Error("Reply cache entry is not owned by this user");
  if ((info.mode & 0o077) !== 0)
    throw new Error("Reply cache entry is not private");
}

function dropFiles(path: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"])
    removeDurable(path + suffix, { force: true });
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
  const dropEntry = db.prepare(
    "DELETE FROM replies WHERE op = ? AND input = ?",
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
      return { result: row.result, fetchedAt: Number(row.fetched_at) };
    },
    write(op, input, result, fetchedAt) {
      open();
      writeStatement.run(op, input, result, fetchedAt);
    },
    drop(op, input) {
      open();
      if (input === undefined) dropOperation.run(op);
      else dropEntry.run(op, input);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const statement of [
        readStatement,
        writeStatement,
        dropOperation,
        dropEntry,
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
    verifyEntry(directory, true);
  security?.directory(cloud);
  security?.directory(replica);
  if (!existsSync(path)) {
    try {
      closeSync(createPrivateFile(path, "wx"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  verifyEntry(path, false);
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
      db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
    } else if (version !== SCHEMA_VERSION)
      throw new Error("Reply cache schema version mismatch");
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
  if (!create && !existsSync(path)) return undefined;
  try {
    return await openOnce(path, security);
  } catch (first) {
    dropFiles(path);
    try {
      return await openOnce(path, security);
    } catch {
      throw first;
    }
  }
}
