// Driver calls only; production durableStore owns joined, failure-poisoned transactions.
import type { Database } from "bun:sqlite";
import type { DatabaseSync } from "node:sqlite";
import type { DurableStorage } from "../src/store.ts";
import { V3_DATA_PROBE } from "../src/v3-store.ts";
type SQLite = Database | DatabaseSync;

export function transactionalKv(
  values: Map<string, unknown>,
  transaction: DurableStorage["transactionSync"],
  onPut?: (key: string) => void,
) {
  function put(key: string, value: unknown) {
    onPut?.(key);
    values.set(key, value);
  }
  return {
    kv: { put },
    put(key: string, value: unknown) {
      put(key, value);
      return Promise.resolve();
    },
    transactionSync<T>(body: () => T): T {
      const before = new Map(values);
      try {
        return transaction(body);
      } catch (error) {
        values.clear();
        for (const [key, value] of before) values.set(key, value);
        throw error;
      }
    },
  };
}

export function scratchStorage<T extends SQLite>(
  Driver: new (path: string) => T,
) {
  const db = new Driver(":memory:");
  return { db, ...storageOf(db) };
}

/** Durable Object style storage over either SQLite driver, counting the statements it runs. */
export function storageOf(
  db: SQLite,
  count = { n: 0 },
  before = (_sql: string) => {},
) {
  const values = new Map<string, unknown>();
  let depth = 0;
  const storage: DurableStorage = {
    sql: {
      exec: (statement, ...bindings) => {
        if (statement !== V3_DATA_PROBE) {
          count.n += 1;
          before(statement);
        }
        const query = db.prepare(statement);
        try {
          const rows = query.all(
            ...(bindings.map((b) =>
              b instanceof ArrayBuffer ? new Uint8Array(b) : b,
            ) as never[]),
          ) as Record<string, unknown>[];
          return { toArray: () => rows };
        } finally {
          if ("finalize" in query) query.finalize();
        }
      },
    },
    ...transactionalKv(values, (body) => {
      const outer = depth === 0;
      if (outer) db.exec("BEGIN");
      depth += 1;
      try {
        const result = body();
        if (outer) db.exec("COMMIT");
        return result;
      } catch (error) {
        if (outer) db.exec("ROLLBACK");
        throw error;
      } finally {
        depth -= 1;
      }
    }),
    get: (key) => Promise.resolve(values.get(key)),
    delete: (key) => Promise.resolve(values.delete(key)),
  };
  return { storage, values };
}
