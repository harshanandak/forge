import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { writableStore } from "../../cloud/src/store.ts";
import {
  plaintextRowsRemain,
  RESEAL_BYTE_LIMIT,
  resealPlaintextRows,
} from "../../cloud/src/v3-reseal.ts";
import {
  bindStorageRowCipher,
  type RowCipher,
} from "../../cloud/src/v3-rows.ts";
import { COMMITS, PAGES, PAGE_SCHEMA } from "../../cloud/src/v3-store.ts";
import { browserStorage } from "./browser-storage.fixture.ts";

const timeout = 30_000;

const cipher = (): RowCipher => ({
  project: "a",
  scope: "do-a",
  version: 1,
  key: randomBytes(32),
  kekId: "kek-test",
  cacheDeadline: undefined,
});

function setup() {
  const sqlite = new Database(":memory:");
  const { storage } = browserStorage(sqlite);
  const db = writableStore(storage);
  db.exec(`CREATE TABLE ${PAGES} ${PAGE_SCHEMA}`);
  db.exec(
    `CREATE TABLE ${COMMITS} (sequence INTEGER PRIMARY KEY CHECK(sequence>0), body TEXT NOT NULL, mac TEXT NOT NULL)`,
  );
  bindStorageRowCipher(storage, cipher());
  return { sqlite, storage, db };
}

const textCount = (db: ReturnType<typeof setup>["db"], table: string) =>
  Number(
    db.get(`SELECT count(*) AS n FROM ${table} WHERE typeof(body)='text'`)!.n,
  );

const typeOf = (db: ReturnType<typeof setup>["db"], id: string) =>
  db.get(`SELECT typeof(body) AS type FROM ${PAGES} WHERE id=?`, [id])?.type;

test(
  "one reseal step seals at most sixteen rows across pages and commits",
  () => {
    const { sqlite, db } = setup();
    try {
      for (let i = 0; i < 10; i++)
        db.run(`INSERT INTO ${PAGES} VALUES (?, ?)`, [`page:${i}`, `p${i}`]);
      for (let sequence = 1; sequence <= 10; sequence++)
        db.run(`INSERT INTO ${COMMITS} VALUES (?, ?, ?)`, [
          sequence,
          `c${sequence}`,
          "mac",
        ]);
      expect(plaintextRowsRemain(db)).toBe(true);
      expect(resealPlaintextRows(db)).toBe(true);
      expect(textCount(db, PAGES)).toBe(0);
      expect(textCount(db, COMMITS)).toBe(4);
      expect(resealPlaintextRows(db)).toBe(false);
      expect(textCount(db, PAGES)).toBe(0);
      expect(textCount(db, COMMITS)).toBe(0);
      expect(plaintextRowsRemain(db)).toBe(false);
    } finally {
      sqlite.close();
    }
  },
  timeout,
);

test(
  "the byte budget stops before the next row and restore staging stays plaintext",
  () => {
    const { sqlite, db } = setup();
    try {
      db.exec(
        "CREATE TABLE cloud_v3_restore (id TEXT PRIMARY KEY, body TEXT NOT NULL)",
      );
      const first = "a".repeat(RESEAL_BYTE_LIMIT - 200);
      db.run(`INSERT INTO ${PAGES} VALUES (?, ?)`, ["page:a", first]);
      db.run(`INSERT INTO ${PAGES} VALUES (?, ?)`, ["page:b", "b".repeat(201)]);
      db.run(`INSERT INTO ${PAGES} VALUES (?, ?)`, ["page:c", "c".repeat(100)]);
      db.run("INSERT INTO cloud_v3_restore VALUES (?, ?)", [
        "staged",
        "plaintext-staged",
      ]);
      expect(resealPlaintextRows(db)).toBe(true);
      expect(typeOf(db, "page:a")).toBe("blob");
      expect(typeOf(db, "page:b")).toBe("text");
      expect(typeOf(db, "page:c")).toBe("text");
      expect(resealPlaintextRows(db)).toBe(false);
      expect(typeOf(db, "page:b")).toBe("blob");
      expect(typeOf(db, "page:c")).toBe("blob");
      expect(
        db.get("SELECT typeof(body) AS type FROM cloud_v3_restore")?.type,
      ).toBe("text");
      expect(db.get("SELECT body FROM cloud_v3_restore")?.body).toBe(
        "plaintext-staged",
      );
    } finally {
      sqlite.close();
    }
  },
  timeout,
);

test(
  "a portable restore without a local pages table still reseals its commits",
  () => {
    const { sqlite, db } = setup();
    try {
      db.exec(`DROP TABLE ${PAGES}`);
      db.run(`INSERT INTO ${COMMITS} VALUES (1, ?, ?)`, ["commit", "mac"]);
      expect(plaintextRowsRemain(db)).toBe(true);
      expect(resealPlaintextRows(db)).toBe(false);
      expect(textCount(db, COMMITS)).toBe(0);
      expect(plaintextRowsRemain(db)).toBe(false);
    } finally {
      sqlite.close();
    }
  },
  timeout,
);
