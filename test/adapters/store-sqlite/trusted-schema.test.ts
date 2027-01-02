import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  createSqliteStore,
  loadBinding,
} from "../../../src/adapters/store-sqlite/index.ts";
import { createMemorySearchIndex } from "../../../src/adapters/store-sqlite/memory-fts.ts";
import type { UpgradeStore } from "../../../src/core/state/index.ts";
import { stateMigrations } from "../../../src/core/state/migrations.ts";
import { discoveryHints } from "../../../src/generated/core-discovery.ts";
import { projectTemp } from "../../support/project-temp.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0).reverse())
    rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(projectTemp(), "forge-trusted-schema-"));
  temps.push(dir);
  return dir;
}

function trustedSchemaValue(db: {
  prepare(sql: string): { get(): unknown; finalize?(): void };
}): number {
  const statement = db.prepare("PRAGMA trusted_schema");
  try {
    const row = statement.get() as { trusted_schema?: number | bigint };
    return Number(row.trusted_schema);
  } finally {
    statement.finalize?.();
  }
}

test("every connection opened through loadBinding disables trusted_schema", async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, "store.sqlite");
  const raw = new Database(dbPath);
  raw.exec("CREATE TABLE sample (id INTEGER PRIMARY KEY)");
  raw.close();

  const connect = await loadBinding();
  for (const [target, readOnly] of [
    [":memory:", false],
    [dbPath, false],
    [dbPath, true],
  ] as const) {
    const db = connect(target, readOnly);
    try {
      expect(trustedSchemaValue(db)).toBe(0);
    } finally {
      db.close();
    }
  }
}, 30_000);

test("untrusted views and triggers using virtual tables are refused", async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, "untrusted.sqlite");
  const raw = new Database(dbPath);
  raw.exec("PRAGMA trusted_schema=ON");
  raw.exec("CREATE TABLE items (text TEXT NOT NULL)");
  raw.exec("CREATE TABLE log (name TEXT NOT NULL)");
  raw.exec(
    "CREATE TRIGGER sync_items AFTER INSERT ON items BEGIN INSERT INTO log SELECT name FROM pragma_table_info('items'); END",
  );
  raw.exec(
    "CREATE VIEW items_view AS SELECT name FROM pragma_table_info('items')",
  );
  raw.exec("INSERT INTO items VALUES ('seed')");
  raw.close();

  const connect = await loadBinding();
  const db = connect(dbPath, false);
  try {
    expect(trustedSchemaValue(db)).toBe(0);
    expect(() =>
      db.prepare("INSERT INTO items VALUES ('blocked')").run(),
    ).toThrow(/unsafe use/i);
    expect(() => db.prepare("SELECT * FROM items_view").all()).toThrow(
      /unsafe use/i,
    );
  } finally {
    db.close();
  }
}, 30_000);

test("normal store triggers, FTS5 search, backup and restore work with trusted_schema off", async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, "state.sqlite");
  const opened = await createSqliteStore(dir).open({
    path: dbPath,
    readOnly: false,
  });
  expect(opened.ok).toBe(true);
  if (!opened.ok) return;
  const store = opened.handle.value as UpgradeStore;
  try {
    expect(Number(store.get("PRAGMA trusted_schema")?.trusted_schema)).toBe(0);
    for (const migration of stateMigrations) {
      for (const statement of migration.statements) store.exec(statement);
    }
    const hint = discoveryHints.find((entry) => entry.searchRange)!;
    const noteKey = hint.searchRange![0] + "1";
    store.run(
      "INSERT INTO state_records (namespace, key, revision, body) VALUES (?, ?, 1, ?)",
      [hint.id, noteKey, JSON.stringify({ value: { text: "alpha note" } })],
    );
    store.run(
      "INSERT INTO state_events (sequence, namespace, key, body) VALUES (1, ?, ?, ?)",
      [
        hint.id,
        noteKey,
        JSON.stringify({ type: `${hint.id}:record.updated@1` }),
      ],
    );
    store.run(
      "INSERT INTO state_requests (namespace, request_id, fingerprint, result) VALUES (?, 'req-1', 'fp-1', '{}')",
      [hint.id],
    );
    expect(
      Number(
        store.get("SELECT sequence FROM state_retention WHERE id=1")?.sequence,
      ),
    ).toBe(1);
    expect(
      store.get(
        "SELECT key FROM state_allocation_keys WHERE namespace=? AND key=?",
        [hint.id, noteKey],
      ),
    ).toBeDefined();
    expect(
      Number(
        store.get(
          "SELECT created_at FROM state_requests WHERE namespace=? AND request_id='req-1'",
          [hint.id],
        )?.created_at,
      ),
    ).toBeGreaterThan(0);

    const searchIndex = createMemorySearchIndex({
      deviceRoot: dir,
      storePaths: new Map([["device", dbPath]]),
    });
    const synced = await searchIndex.sync("device", () => ({
      docs: [{ number: 1, text: "alpha note", tags: ["sqlite"] }],
      lastNumber: 1,
      done: true,
    }));
    expect(synced).toBe(true);
    const search = await searchIndex.query("device", { terms: ["alpha"] });
    expect(search.status).toBe("ok");
    if (search.status === "ok") {
      expect(search.hits.map((hit) => hit.number)).toEqual([1]);
    }

    const backup = store.backupUpgrade("check");
    expect(existsSync(join(dir, backup.name))).toBe(true);
    backup.discard();

    const image = store.exportImage();
    store.run(
      "INSERT INTO state_events (sequence, namespace, key, body) VALUES (2, ?, ?, '{}')",
      [hint.id, noteKey],
    );
    store.restoreImage(
      image,
      () => {},
      () => {},
      () => {},
    );
    expect(Number(store.get("PRAGMA trusted_schema")?.trusted_schema)).toBe(0);
    expect(Number(store.get("SELECT count(*) AS n FROM state_events")?.n)).toBe(
      1,
    );
  } finally {
    await opened.handle.close();
  }
}, 30_000);
