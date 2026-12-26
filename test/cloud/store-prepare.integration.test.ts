import { expect, test } from "bun:test";
import { DatabaseSync } from "node:sqlite";
import { writableStore, type DurableStorage } from "../../cloud/src/store.ts";

function fakeStorage(): { storage: DurableStorage; close: () => void } {
  const raw = new DatabaseSync(":memory:");
  const storage: DurableStorage = {
    sql: {
      exec(statement, ...bindings) {
        const params = bindings.map((binding) =>
          binding instanceof ArrayBuffer ? new Uint8Array(binding) : binding,
        );
        const prepared = raw.prepare(statement);
        (
          prepared as unknown as {
            setReadBigInts?: (value: boolean) => void;
          }
        ).setReadBigInts?.(true);
        const names = prepared.columns().map((column) => column.name);
        let materialized = false;
        let executed = false;
        const cursor = {
          toArray() {
            materialized = true;
            if (executed) return [];
            executed = true;
            let rows: Record<string, unknown>[] = [];
            if (names.length > 0) rows = prepared.all(...params);
            else prepared.run(...params);
            return rows.map((row) =>
              Object.fromEntries(
                Object.entries(row).map(([key, value]) => [
                  key,
                  typeof value === "bigint" ? Number(value) : value,
                ]),
              ),
            );
          },
        };
        Object.defineProperty(cursor, "columnNames", {
          enumerable: true,
          get: () => (materialized ? names : undefined),
        });
        return cursor;
      },
    },
    transactionSync<T>(body: () => T): T {
      raw.exec("BEGIN");
      try {
        const result = body();
        raw.exec("COMMIT");
        return result;
      } catch (error) {
        raw.exec("ROLLBACK");
        throw error;
      }
    },
    get: () => Promise.resolve(undefined),
    kv: { put() {} },
    put: () => Promise.resolve(),
    delete: () => Promise.resolve(false),
  };
  return { storage, close: () => raw.close() };
}

test("writableStore prepare captures changes and last insert rowid at exec time", () => {
  const { storage, close } = fakeStorage();
  try {
    const db = writableStore(storage);
    db.exec("CREATE TABLE probe (id INTEGER PRIMARY KEY, v TEXT)");
    const prepared = db.prepare?.("INSERT INTO probe (v) VALUES ('one')");
    if (prepared === undefined) throw new Error("prepare is required");
    db.run("INSERT INTO probe (v) VALUES ('two')");
    expect(prepared.run()).toEqual({ changes: 1, lastInsertRowid: 1 });
    expect(db.all("SELECT v FROM probe ORDER BY id")).toEqual([
      { v: "one" },
      { v: "two" },
    ]);
  } finally {
    close();
  }
}, 30_000);

test("writableStore prepare reports column names for an empty select", () => {
  const { storage, close } = fakeStorage();
  try {
    const db = writableStore(storage);
    db.exec("CREATE TABLE probe (id INTEGER PRIMARY KEY, v TEXT)");
    const prepared = db.prepare?.("SELECT id, v FROM probe WHERE 0");
    if (prepared === undefined) throw new Error("prepare is required");
    expect(prepared.columnCount).toBe(2);
    expect(prepared.all()).toEqual([]);
  } finally {
    close();
  }
}, 30_000);
