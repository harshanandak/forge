import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  bindStorageRowCipher,
  openBody,
  openBodyRows,
  ROW_ENCRYPTION_OVERHEAD,
  type RowCipher,
  sealBody,
} from "../../cloud/src/v3-rows.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { browserStorage } from "./browser-storage.fixture.ts";

const timeout = 30_000;

const newCipher = (version = 1): RowCipher => ({
  project: "a",
  scope: "do-a",
  version,
  key: randomBytes(32),
});

function setup() {
  const sqlite = new Database(":memory:");
  const { storage } = browserStorage(sqlite);
  return { sqlite, storage, db: writableStore(storage) };
}

function codeOf(run: () => unknown) {
  try {
    run();
  } catch (error) {
    return (error as { error?: { code?: string } }).error?.code;
  }
  return undefined;
}

test(
  "an unbound store keeps plaintext and a bound store seals and reopens a row",
  () => {
    const { db, storage } = setup();
    const text = `canary-${randomBytes(8).toString("hex")}`;
    expect(sealBody(db, "page", "page:0", text)).toBe(text);
    bindStorageRowCipher(storage, newCipher());
    const sealed = sealBody(db, "page", "page:0", text);
    expect(sealed).toBeInstanceOf(Uint8Array);
    if (!(sealed instanceof Uint8Array)) throw new Error("not sealed");
    expect(sealed.byteLength).toBe(
      ROW_ENCRYPTION_OVERHEAD + Buffer.byteLength(text),
    );
    expect(sealed[0]).toBe(1);
    expect(Buffer.from(sealed).includes(text)).toBe(false);
    expect(openBody(db, "page", "page:0", sealed)).toBe(text);
    expect(openBody(writableStore(storage), "page", "page:0", sealed)).toBe(
      text,
    );
  },
  timeout,
);

test(
  "a flipped byte, a swapped row, another binding or a missing cipher fails closed",
  () => {
    const { db, storage } = setup();
    const cipher = newCipher();
    bindStorageRowCipher(storage, cipher);
    const first = sealBody(db, "page", "page:0", "first");
    const second = sealBody(db, "page", "page:1", "second");
    expect(first).toBeInstanceOf(Uint8Array);
    if (!(first instanceof Uint8Array)) throw new Error("not sealed");
    const flipped = first.slice();
    flipped[flipped.length - 1] = flipped[flipped.length - 1]! ^ 1;
    expect(codeOf(() => openBody(db, "page", "page:0", flipped))).toBe(
      "UNAVAILABLE",
    );
    expect(codeOf(() => openBody(db, "page", "page:0", second))).toBe(
      "UNAVAILABLE",
    );
    expect(codeOf(() => openBody(db, "commit", "1", first))).toBe(
      "UNAVAILABLE",
    );
    bindStorageRowCipher(storage, { ...cipher, project: "b" });
    expect(codeOf(() => openBody(db, "page", "page:0", first))).toBe(
      "UNAVAILABLE",
    );
    bindStorageRowCipher(storage, { ...cipher, scope: "do-b" });
    expect(codeOf(() => openBody(db, "page", "page:0", first))).toBe(
      "UNAVAILABLE",
    );
    bindStorageRowCipher(storage, { ...cipher, version: 2 });
    expect(codeOf(() => openBody(db, "page", "page:0", first))).toBe(
      "KMS_UNAVAILABLE",
    );
    bindStorageRowCipher(storage, undefined);
    expect(codeOf(() => openBody(db, "page", "page:0", first))).toBe(
      "KMS_UNAVAILABLE",
    );
  },
  timeout,
);

test(
  "openBodyRows opens sealed rows, passes plaintext through and preserves null",
  () => {
    const { db, storage } = setup();
    bindStorageRowCipher(storage, newCipher());
    const sealed = sealBody(db, "commit", "1", "sealed");
    const rows = openBodyRows(
      db,
      "commit",
      [
        { sequence: 1, body: sealed },
        { sequence: 2, body: "plain" },
        { sequence: 3, body: null },
      ],
      (row) => String(row.sequence),
    );
    expect(rows.map((row) => row.body)).toEqual(["sealed", "plain", null]);
    expect(rows.map((row) => row.sequence)).toEqual([1, 2, 3]);
  },
  timeout,
);
