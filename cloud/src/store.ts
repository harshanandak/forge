// A synchronous SqlDatabase over a Durable Object's SQLite storage, so Forge's state owner runs
// in the Durable Object unchanged. Reads and writes go through ctx.storage.sql.exec; a transaction
// is ctx.storage.transactionSync, and a nested one joins the outer.
import type { SqlDatabase, SqlRow, SqlValue } from "../../src/ports/store.ts";

type Binding = string | number | null | ArrayBuffer;

const databaseStores = new WeakMap<SqlDatabase, object>();
const rawStores = new WeakMap<object, object>();

export function registerRawStorage(wrapper: object, raw: object): void {
  rawStores.set(wrapper, raw);
}

export function canonicalStorage(storage: object): object {
  return rawStores.get(storage) ?? storage;
}

export function registerRowStore(storage: object, db: SqlDatabase): void {
  databaseStores.set(db, canonicalStorage(storage));
}

export function inheritRowStore(target: object, source: object): void {
  const storage = databaseStores.get(source as SqlDatabase);
  if (storage !== undefined) databaseStores.set(target as SqlDatabase, storage);
}

export function rowStoreOf(db: SqlDatabase): object | undefined {
  return databaseStores.get(db);
}
export interface DurableSocket {
  readonly readyState: number;
  send(message: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}
export interface DurableSockets {
  accept(socket: DurableSocket, tags: readonly string[]): void;
  open(tag?: string): readonly DurableSocket[];
  autoResponse(request: string, response: string): void;
}
export interface DurableState {
  readonly storage: DurableStorage;
  readonly testV3?: boolean;
  readonly formatVersion?: number;
  readonly id?: { readonly name?: string; toString(): string };
  readonly sockets?: DurableSockets;
  readonly socketPair?: () => readonly [DurableSocket, DurableSocket];
  readonly socketResponse?: (socket: DurableSocket) => Response;
  readonly kmsFetch?: (input: Request, init?: RequestInit) => Promise<Response>;
}
export interface DurableStorage {
  readonly kv?: { put(key: string, value: unknown): void } | undefined;
  readonly sql: {
    exec(
      statement: string,
      ...bindings: Binding[]
    ): {
      toArray(): Record<string, unknown>[];
      columnNames?: readonly string[];
    };
  };
  transactionSync<T>(body: () => T): T;
  sync?(): Promise<void>;
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<unknown>;
  getAlarm?(): Promise<number | null>;
  setAlarm?(time: number): Promise<void>;
}

/** The only table that records the schema version: Durable Object SQLite has no PRAGMA user_version. */
export const PRAGMA_TABLE = "domain_cloud_pragma";

function bind(value: SqlValue): Binding {
  if (typeof value === "bigint") {
    // Integers past 2^53 would be read back as a different number, so they are never written.
    const n = Number(value);
    if (!Number.isSafeInteger(n))
      throw new RangeError("Unsafe integer refused");
    return n;
  }
  return value instanceof Uint8Array ? value.slice().buffer : value;
}

function synchronous<T>(body: () => T): T {
  const result = body();
  if (result instanceof Promise)
    throw new Error("A transaction body must be synchronous");
  return result;
}

/** The fixed probe the constructor of a read-only view runs, with the table name bound. */
export const TABLE_PROBE =
  "SELECT name FROM sqlite_schema WHERE type='table' AND name=?";

/**
 * A read-only view for a request that must not set anything up: it creates no table, runs no
 * migration and writes no row. Undefined when `table` does not exist yet.
 */
export function readOnlyStore(
  storage: DurableStorage,
  table: string,
  statements: readonly string[],
): SqlDatabase | undefined {
  // Copied now, so changing the caller's array later grants nothing.
  const allowed = new Set(statements);
  const execute = (statement: string, params: readonly SqlValue[] = []) =>
    storage.sql.exec(statement, ...params.map(bind)).toArray() as SqlRow[];
  const refuse = (): never => {
    throw new Error("This view is read-only");
  };
  // The one place `get` and `all` reach storage: an unlisted statement stops here, unrun.
  const guarded = (statement: string, params?: readonly SqlValue[]) =>
    allowed.has(statement) ? execute(statement, params) : refuse();
  // The probe runs directly, only while the view is built; it is not part of the allowlist.
  if (execute(TABLE_PROBE, [table]).length === 0) return undefined;
  const view: SqlDatabase = {
    exec: refuse,
    run: refuse,
    transaction: refuse,
    all: guarded,
    get: (statement, params) => guarded(statement, params)[0],
  };
  registerRowStore(storage, view);
  return view;
}

export function durableStore(storage: DurableStorage): SqlDatabase {
  initializePragma(storage);
  return writableStore(storage);
}

export function initializePragma({ sql }: DurableStorage): void {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS ${PRAGMA_TABLE} (name TEXT PRIMARY KEY, value INTEGER NOT NULL)`,
  );
  sql.exec(`INSERT OR IGNORE INTO ${PRAGMA_TABLE} VALUES ('user_version', 0)`);
}

/** Construction alone grants no schema or migration authority. */
export function writableStore(storage: DurableStorage): SqlDatabase {
  const { sql } = storage;
  let active = false;
  let innerFailed = false;

  const rewrite = (statement: string): string => {
    const text = statement.trim();
    let run = statement;
    if (/^PRAGMA user_version$/i.test(text)) {
      run = `SELECT value AS user_version FROM ${PRAGMA_TABLE} WHERE name='user_version'`;
    } else if (/^PRAGMA user_version\s*=\s*\d+$/i.test(text)) {
      run = `UPDATE ${PRAGMA_TABLE} SET value=${Number(text.split("=")[1])} WHERE name='user_version'`;
    } else if (
      text === "SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name"
    ) {
      // Tables owned by the runtime, not by Forge.
      run =
        "SELECT name FROM sqlite_schema WHERE type='table' AND name != '__miniflare_do_name' AND lower(name) NOT GLOB '_cf_*' ORDER BY name";
    }
    return run;
  };

  const mapRow = (row: Record<string, unknown>): SqlRow =>
    Object.fromEntries(
      Object.entries(row).map(([key, value]) => [
        key,
        value instanceof ArrayBuffer ? new Uint8Array(value) : value,
      ]),
    ) as SqlRow;

  const rows = (
    statement: string,
    params: readonly SqlValue[] = [],
  ): SqlRow[] =>
    sql
      .exec(rewrite(statement), ...params.map(bind))
      .toArray()
      .map(mapRow);

  const db: SqlDatabase = {
    exec(statement) {
      rows(statement);
    },
    run(statement, params = []) {
      rows(statement, params);
      const row = rows(
        "SELECT changes() AS changes, last_insert_rowid() AS id",
      )[0]!;
      return { changes: Number(row.changes), lastInsertRowid: Number(row.id) };
    },
    get: (statement, params = []) => rows(statement, params)[0],
    all: (statement, params = []) => rows(statement, params),
    prepare: (statement, params = []) => {
      const cursor = sql.exec(rewrite(statement), ...params.map(bind));
      let cached: SqlRow[] | undefined;
      const materialize = (): SqlRow[] => {
        cached ??= cursor.toArray().map(mapRow);
        return cached;
      };
      const materialized = materialize();
      const changeRow = rows(
        "SELECT changes() AS changes, last_insert_rowid() AS id",
      )[0]!;
      const runResult = {
        changes: Number(changeRow.changes),
        lastInsertRowid: Number(changeRow.id),
      };
      return {
        columnCount:
          cursor.columnNames?.length ??
          (materialized.length > 0 ? Object.keys(materialized[0]!).length : 0),
        all: () => materialized,
        run: () => runResult,
      };
    },
    transaction<T>(body: () => T): T {
      // A transaction inside another joins it: its writes commit or roll back with the outer one.
      // If the inner body throws, the outer one is marked failed and aborts even when its own code
      // catches that error, so a failed inner write is never committed.
      if (active) {
        try {
          return synchronous(body);
        } catch (error) {
          innerFailed = true;
          throw error;
        }
      }
      return storage.transactionSync(() => {
        active = true;
        innerFailed = false;
        try {
          const result = synchronous(body);
          if (innerFailed)
            throw new Error(
              "An inner transaction failed, so the outer one aborts",
            );
          return result;
        } finally {
          active = false;
          innerFailed = false;
        }
      });
    },
  };
  registerRowStore(storage, db);
  return db;
}
