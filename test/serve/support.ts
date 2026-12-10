import { createServer } from "node:net";
import { DatabaseSync } from "node:sqlite";
import type { SqlDatabase, SqlValue } from "../../src/ports/store.ts";

export interface TestDatabase extends SqlDatabase {
  readonly execLog: string[];
  close(): void;
}

export function makeDatabase(path = ":memory:"): TestDatabase {
  const raw = new DatabaseSync(path);
  const execLog: string[] = [];
  let depth = 0;
  let counter = 0;
  const run = (
    sql: string,
    params: readonly SqlValue[] = [],
  ): { changes: number; lastInsertRowid: number | bigint } => {
    const statement = raw.prepare(sql);
    try {
      const result = statement.run(...params);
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
        return statement.get(...params) ?? undefined;
      } finally {
        (statement as unknown as { finalize?: () => void }).finalize?.();
      }
    },
    all(sql, params = []) {
      const statement = raw.prepare(sql);
      try {
        return statement.all(...params);
      } finally {
        (statement as unknown as { finalize?: () => void }).finalize?.();
      }
    },
    transaction<T>(body: () => T): T {
      if (depth > 0) {
        counter += 1;
        const name = `forge_serve_sp_${counter}`;
        raw.exec(`SAVEPOINT ${name}`);
        depth += 1;
        try {
          const result = body();
          raw.exec(`RELEASE ${name}`);
          return result;
        } catch (error) {
          try {
            raw.exec(`ROLLBACK TO ${name}`);
            raw.exec(`RELEASE ${name}`);
          } catch {
            throw error;
          }
          throw error;
        } finally {
          depth -= 1;
        }
      }
      raw.exec("BEGIN IMMEDIATE");
      depth = 1;
      try {
        const result = body();
        raw.exec("COMMIT");
        return result;
      } catch (error) {
        raw.exec("ROLLBACK");
        throw error;
      } finally {
        depth = 0;
      }
    },
    close() {
      raw.close();
    },
  };
}

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("free port lookup failed");
  const port = address.port;
  await new Promise<void>((resolveClose) => {
    server.close(() => resolveClose());
  });
  return port;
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
