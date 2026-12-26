import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import type {
  FtsPurgeOutcome,
  MemorySearchIndex,
} from "../../ports/memory-search-index.ts";
import {
  directoryEntries,
  ensurePrivateDirectory,
  pathExists,
  removeDurable,
  renameDurable,
  reservePrivateFile,
} from "./file-ops.ts";
import { sanitizeFtsTerms } from "./fts-query.ts";
import { privateEntry, type PrivateFileGuard } from "./private-files.ts";
import { loadBinding } from "./index.ts";
export const MEMORY_FTS_SCHEMA_VERSION = 1;
const SYNC_PAGE_SIZE = 200;
const SUFFIXES = ["", "-wal", "-shm", "-journal"] as const;
const REBUILD_CODES = new Set(["SQLITE_CORRUPT", "SQLITE_NOTADB"]);
const FTS_DDL =
  "CREATE VIRTUAL TABLE notes_fts USING fts5(note_number UNINDEXED, text, tags, proposal_text, proposal_tags, tokenize=\"porter unicode61 tokenchars '+#'\")";
type Binding = ReturnType<Awaited<ReturnType<typeof loadBinding>>>;
export interface MemorySearchIndexOptions {
  readonly deviceRoot: string;
  readonly storePaths: ReadonlyMap<string, string>;
  readonly security?: PrivateFileGuard;
  readonly warn?: (w: NonNullable<FtsPurgeOutcome["warning"]>) => void;
  readonly removeFile?: (path: string) => void;
  readonly checkActive?: () => void;
}
const cacheDir = (root: string) => join(root, "cache", "memory-fts");
export const memoryFtsPath = (root: string, key: string): string =>
  join(
    cacheDir(root),
    `${createHash("sha256").update(`${MEMORY_FTS_SCHEMA_VERSION}|${key}`).digest("hex").slice(0, 32)}.sqlite`,
  );
const errCode = (e: unknown) =>
  typeof (e as { code?: unknown } | null)?.code === "string"
    ? (e as { code: string }).code
    : undefined;
const closeDb = (db: Binding | undefined) => {
  try {
    db?.close();
  } catch {
    return;
  }
};
function one<T = Record<string, unknown>>(
  db: Binding,
  sql: string,
  ...args: (string | number)[]
): T | undefined {
  const s = db.prepare(sql);
  try {
    return (s.get(...args) ?? undefined) as T | undefined;
  } finally {
    s.finalize?.();
  }
}
async function readStamp(sourcePath: string | undefined) {
  if (!sourcePath || !pathExists(sourcePath)) return undefined;
  let db: Binding | undefined;
  try {
    db = (await loadBinding())(sourcePath, true);
    const row = one(
      db,
      "SELECT identity, generation, (SELECT COALESCE(MAX(sequence), 0) FROM state_events) AS seq, COUNT(key) AS n, COALESCE(SUM(revision), 0) AS r FROM state_store_generation LEFT JOIN state_records ON namespace='forge/memory' AND key >= 'note/' AND key < 'note/\u{10FFFF}' WHERE state_store_generation.id=1 GROUP BY identity, generation",
    );
    if (!row) return undefined;
    return {
      noteCount: Number(row.n),
      value: JSON.stringify(Object.values(row).map(String)),
    };
  } catch {
    return undefined;
  } finally {
    closeDb(db);
  }
}
export function createMemorySearchIndex(
  options: MemorySearchIndexOptions,
): MemorySearchIndex {
  const pending = new Set<string>();
  const remove =
    options.removeFile ?? ((p: string) => removeDurable(p, { force: true }));
  let unavailable = false;
  const tryRemove = (target: string): number => {
    try {
      if (pathExists(target)) remove(target);
      return 0;
    } catch (e) {
      return errCode(e) === "ENOENT" ? 0 : 1;
    }
  };
  const warnPurge = (key: string) => {
    const warning = {
      code: "MEMORY_INDEX_PURGE_FAILED",
      message: `Could not remove stale memory search index files for ${key}; no hits will be served from it and the next search will retry removal.`,
    };
    options.warn?.(warning);
    return warning;
  };
  const purgeFiles = (path: string, key: string): FtsPurgeOutcome => {
    let failed = 0;
    for (const s of SUFFIXES) failed += tryRemove(path + s);
    const dir = dirname(path);
    const prefix = `${basename(path)}.rebuild-`;
    try {
      if (pathExists(dir))
        for (const name of directoryEntries(dir))
          if (name.startsWith(prefix)) failed += tryRemove(join(dir, name));
    } catch (e) {
      if (errCode(e) !== "ENOENT") failed += 1;
    }
    if (failed === 0) {
      pending.delete(key);
      return { ok: true };
    }
    pending.add(key);
    return { ok: false, warning: warnPurge(key) };
  };
  const cleanup = (path: string) => {
    for (const s of SUFFIXES) {
      try {
        removeDurable(path + s, { force: true });
      } catch {
        continue;
      }
    }
  };
  const noFts5 = (e: unknown) =>
    (e instanceof Error ? e.message : String(e))
      .toLowerCase()
      .includes("no such module: fts5");
  const meta = (db: Binding, name: string) => {
    const v = one<{ value?: unknown }>(
      db,
      "SELECT value FROM meta WHERE name = ?",
      name,
    )?.value;
    return typeof v === "string" ? v : undefined;
  };
  return {
    async query(storeKey, req) {
      options.checkActive?.();
      if (unavailable) return { status: "unavailable" };
      const q = sanitizeFtsTerms(req.terms);
      if (q === undefined) return { status: "unavailable" };
      const path = memoryFtsPath(options.deviceRoot, storeKey);
      if (pending.has(storeKey) && !purgeFiles(path, storeKey).ok)
        return { status: "unavailable" };
      const stamp = await readStamp(options.storePaths.get(storeKey));
      if (!stamp) return { status: "unavailable" };
      if (stamp.noteCount === 0) {
        if (pathExists(path)) purgeFiles(path, storeKey);
        return { status: "ok", hits: [], maxNumber: 0, hasMore: false };
      }
      try {
        if (!privateEntry(path, false)) return { status: "stale" };
      } catch {
        return purgeFiles(path, storeKey).ok
          ? { status: "stale" }
          : { status: "unavailable" };
      }
      let db: Binding | undefined;
      try {
        db = (await loadBinding())(path, true);
        const uv = Object.values(one(db, "PRAGMA user_version") ?? {})[0];
        if (
          Number(uv) !== MEMORY_FTS_SCHEMA_VERSION ||
          meta(db, "store_stamp") !== stamp.value
        )
          return { status: "stale" };
        const maxNumber = Number(meta(db, "max_number") ?? 0);
        const maxExclusive = req.maxNumberExclusive;
        const bounded = maxExclusive !== undefined && maxExclusive > 0;
        const limit =
          req.limit && req.limit > 0 ? Math.floor(req.limit) : undefined;
        const offset = Math.max(0, Math.floor(req.offset ?? 0));
        const sql =
          `SELECT CAST(note_number AS INTEGER) AS n, -bm25(notes_fts) AS s FROM notes_fts WHERE notes_fts MATCH ?` +
          (bounded ? " AND CAST(note_number AS INTEGER) < ?" : "") +
          " ORDER BY s DESC, n DESC" +
          (limit !== undefined ? " LIMIT ? OFFSET ?" : "");
        const params: (string | number)[] = [q];
        if (bounded) params.push(maxExclusive);
        if (limit !== undefined) params.push(limit + 1, offset);
        const stmt = db.prepare(sql);
        try {
          const rows = stmt.all(...params) as readonly {
            n?: unknown;
            s?: unknown;
          }[];
          const hasMore = limit !== undefined && rows.length > limit;
          const sliced = hasMore ? rows.slice(0, limit) : rows;
          return {
            status: "ok",
            hits: sliced.map((r) => ({
              number: Number(r.n),
              score: Number(r.s),
            })),
            maxNumber,
            hasMore,
          };
        } finally {
          stmt.finalize?.();
        }
      } catch (e) {
        if (noFts5(e)) {
          unavailable = true;
          return { status: "unavailable" };
        }
        const code = errCode(e);
        if (code && REBUILD_CODES.has(code)) {
          closeDb(db);
          db = undefined;
          return purgeFiles(path, storeKey).ok
            ? { status: "stale" }
            : { status: "unavailable" };
        }
        return { status: "stale" };
      } finally {
        closeDb(db);
      }
    },
    async sync(storeKey, readPage) {
      options.checkActive?.();
      if (unavailable) return false;
      const path = memoryFtsPath(options.deviceRoot, storeKey);
      if (pending.has(storeKey) && !purgeFiles(path, storeKey).ok) return false;
      const sourcePath = options.storePaths.get(storeKey);
      const stamp = await readStamp(sourcePath);
      if (!stamp) return false;
      if (stamp.noteCount === 0) {
        if (pathExists(path)) purgeFiles(path, storeKey);
        return true;
      }
      const dir = cacheDir(options.deviceRoot);
      const tmp = `${path}.rebuild-${process.pid}-${randomUUID()}`;
      let db: Binding | undefined;
      try {
        ensurePrivateDirectory(dir);
        options.security?.directory(dirname(dir));
        options.security?.directory(dir);
        reservePrivateFile(tmp);
        options.security?.file(tmp);
        db = (await loadBinding())(tmp, false);
        db.exec(
          `PRAGMA journal_mode=DELETE; ${FTS_DDL}; CREATE TABLE meta (name TEXT NOT NULL PRIMARY KEY, value TEXT NOT NULL)`,
        );
        const insert = db.prepare(
          "INSERT INTO notes_fts (note_number, text, tags, proposal_text, proposal_tags) VALUES (?, ?, ?, ?, ?)",
        );
        let live = 0;
        let maxNumber = 0;
        let after = 0;
        db.exec("BEGIN");
        try {
          for (;;) {
            options.checkActive?.();
            const page = await readPage(after, SYNC_PAGE_SIZE);
            for (const doc of page.docs) {
              insert.run(
                doc.number,
                doc.text,
                doc.tags.join(" "),
                doc.proposalText ?? "",
                doc.proposalTags?.join(" ") ?? "",
              );
              live += 1;
              if (doc.number > maxNumber) maxNumber = doc.number;
            }
            if (page.lastNumber > maxNumber) maxNumber = page.lastNumber;
            if (page.done) break;
            if (page.lastNumber <= after)
              throw new Error("Sync page did not advance");
            after = page.lastNumber;
          }
          if (live === 0) db.exec("ROLLBACK");
          else {
            const put = db.prepare(
              "INSERT INTO meta (name, value) VALUES (?, ?)",
            );
            try {
              put.run("store_stamp", stamp.value);
              put.run("max_number", String(maxNumber));
            } finally {
              put.finalize?.();
            }
            db.exec(`PRAGMA user_version=${MEMORY_FTS_SCHEMA_VERSION}; COMMIT`);
          }
        } finally {
          insert.finalize?.();
        }
        db.close();
        db = undefined;
        if (live === 0) {
          cleanup(tmp);
          if (pathExists(path)) purgeFiles(path, storeKey);
          return false;
        }
        const pre = await readStamp(sourcePath);
        if (!pre || pre.value !== stamp.value) {
          cleanup(tmp);
          return false;
        }
        renameDurable(tmp, path);
        const post = await readStamp(sourcePath);
        if (!post || post.value !== stamp.value) {
          purgeFiles(path, storeKey);
          return false;
        }
        let sidecarFailed = 0;
        for (const s of ["-wal", "-shm", "-journal"])
          sidecarFailed += tryRemove(path + s);
        if (sidecarFailed > 0) {
          pending.add(storeKey);
          warnPurge(storeKey);
          return false;
        }
        pending.delete(storeKey);
        return true;
      } catch (e) {
        closeDb(db);
        cleanup(tmp);
        if (noFts5(e)) unavailable = true;
        return false;
      }
    },
    purge(storeKey) {
      return Promise.resolve(
        purgeFiles(memoryFtsPath(options.deviceRoot, storeKey), storeKey),
      );
    },
  };
}
