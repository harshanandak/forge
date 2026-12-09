import { DatabaseSync } from "node:sqlite";
import type { SqlDatabase, SqlRow, SqlValue } from "../../src/ports/store.ts";

export interface TestDatabase extends SqlDatabase {
  readonly execLog: string[];
  close(): void;
}

export function makeDatabase(): TestDatabase {
  const raw = new DatabaseSync(":memory:");
  const execLog: string[] = [];
  const run = (
    sql: string,
    params: readonly SqlValue[] = [],
  ): { changes: number; lastInsertRowid: number | bigint } => {
    const statement = raw.prepare(sql);
    try {
      const result = statement.run(...params) as {
        changes: number | bigint;
        lastInsertRowid: number | bigint;
      };
      return {
        changes: Number(result.changes),
        lastInsertRowid: result.lastInsertRowid,
      };
    } finally {
      (statement as unknown as { finalize?: () => void }).finalize?.();
    }
  };
  return {
    execLog,
    exec(sql) {
      execLog.push(sql);
      raw.exec(sql);
    },
    run,
    get(sql, params = []) {
      const statement = raw.prepare(sql);
      try {
        return (statement.get(...params) ?? undefined) as SqlRow | undefined;
      } finally {
        (statement as unknown as { finalize?: () => void }).finalize?.();
      }
    },
    all(sql, params = []) {
      const statement = raw.prepare(sql);
      try {
        return statement.all(...params) as SqlRow[];
      } finally {
        (statement as unknown as { finalize?: () => void }).finalize?.();
      }
    },
    transaction<T>(body: () => T): T {
      raw.exec("BEGIN IMMEDIATE");
      try {
        const result = body();
        raw.exec("COMMIT");
        return result;
      } catch (error) {
        raw.exec("ROLLBACK");
        throw error;
      }
    },
    close() {
      raw.close();
    },
  };
}

export function makeOpener() {
  const byPath = new Map<string, TestDatabase>();
  const opened: string[] = [];
  return {
    byPath,
    opened,
    open: (path: string): Promise<TestDatabase> => {
      opened.push(path);
      const existing = byPath.get(path);
      if (existing !== undefined) return Promise.resolve(existing);
      const db = makeDatabase();
      byPath.set(path, db);
      return Promise.resolve(db);
    },
  };
}
