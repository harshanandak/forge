import assert from "node:assert/strict";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const adapter = await import(
  new URL("../../../src/adapters/store-sqlite/index.ts", import.meta.url).href
);
const Database =
  "Bun" in globalThis
    ? (await import("bun:sqlite")).Database
    : (await import("node:sqlite")).DatabaseSync;
const mode = process.argv[2];
const directory = realpathSync(mkdtempSync(join(tmpdir(), "forge-wal-")));
const path = join(directory, "live.db");
const handles = [];

const sidecars = () =>
  ["-wal", "-shm", "-journal"].filter((suffix) => existsSync(path + suffix));
const journalBytes = () => {
  const header = Buffer.alloc(20);
  const fd = openSync(path, "r");
  try {
    readSync(fd, header, 0, header.length, 0);
  } finally {
    closeSync(fd);
  }
  return `${header[18]}/${header[19]}`;
};
const rawWrite = (sql) => {
  const raw = new Database(path);
  try {
    raw.exec(sql);
  } finally {
    raw.close();
  }
};
const open = async (hooks = {}, options = {}) => {
  const result = await adapter
    .createSqliteStore(directory, hooks)
    .open({ path: "live.db", readOnly: false, journal: "wal", ...options });
  assert.equal(result.ok, true, result.ok ? "" : result.unavailable.reason);
  handles.push(result.handle);
  return result.handle;
};
const snapshot = async () => {
  const result = await adapter
    .createSqliteStore(directory)
    .open({ path: ":memory:", readOnly: false });
  assert.equal(result.ok, true);
  handles.push(result.handle);
  result.handle.value.exec("CREATE TABLE entries(value TEXT)");
  result.handle.value.run("INSERT INTO entries VALUES ('snapshot')");
  return result.handle.value.exportImage();
};
const rows = (db) =>
  db
    .all("SELECT value FROM entries")
    .map((row) => row.value)
    .sort();
const seed = async (hooks) => {
  const handle = await open(hooks);
  handle.value.exec("CREATE TABLE entries(value TEXT)");
  handle.value.run("INSERT INTO entries VALUES ('live')");
  assert.equal(journalBytes(), "2/2");
  return handle;
};

try {
  if (mode === "reopen") {
    const first = await open();
    first.value.exec("CREATE TABLE entries(value TEXT)");
    first.value.run("INSERT INTO entries VALUES ('kept')");
    await first.close();
    assert.equal(journalBytes(), "2/2");
    assert.deepEqual(sidecars(), []);
    let verified = 0;
    const second = await open(
      {
        step(step) {
          if (step === "connected")
            assert.deepEqual(readdirSync(directory), ["live.db"]);
        },
      },
      {
        guard: () => () => {},
        verifyExisting(db) {
          verified++;
          assert.deepEqual(rows(db), ["kept"]);
          assert.deepEqual(readdirSync(directory), ["live.db"]);
        },
      },
    );
    assert.equal(verified, 1);
    assert.deepEqual(rows(second.value), ["kept"]);
    await second.close();
    assert.deepEqual(sidecars(), []);
    assert.equal(journalBytes(), "2/2");
  } else if (mode === "default-delete") {
    const handle = await open({}, { journal: undefined });
    assert.equal(
      handle.value.get("PRAGMA journal_mode").journal_mode,
      "delete",
    );
    assert.equal(journalBytes(), "1/1");
    await handle.close();
    assert.deepEqual(sidecars(), []);
  } else if (mode === "pragmas") {
    const writes = [];
    const report = (journal) => ({
      exec(sql) {
        writes.push(sql);
      },
      prepare: () => ({
        get: () => ({ journal_mode: journal, synchronous: 2n, fullfsync: 1n }),
        finalize() {},
      }),
    });
    adapter.applyDurability(report("wal"), "live.db", true);
    assert.match(writes.join(";"), /PRAGMA journal_mode=WAL/);
    assert.throws(
      () => adapter.applyDurability(report("delete"), "live.db", true),
      {
        name: "StoreRestoringError",
      },
    );
    assert.throws(() => adapter.applyDurability(report("wal"), "live.db"), {
      name: "StoreRestoringError",
    });
  } else if (mode === "reader-close") {
    const first = await open();
    first.value.exec("CREATE TABLE entries(value TEXT)");
    first.value.run("INSERT INTO entries VALUES ('kept')");
    await first.close();
    const reader = await open({}, { readOnly: true });
    assert.deepEqual(rows(reader.value), ["kept"]);
    assert.throws(() => reader.value.run("INSERT INTO entries VALUES ('x')"));
    await reader.close();
    assert.deepEqual(sidecars(), []);
  } else if (mode === "out-of-band-open:retained") {
    const image = await snapshot();
    let held;
    const target = await seed({
      step(step) {
        if (step === "retained") {
          held = new Database(path);
          held.exec("INSERT INTO entries VALUES ('out-of-band')");
        }
      },
    });
    try {
      assert.throws(
        () =>
          target.value.restoreImage(
            image,
            () => {},
            () => {},
            () => {},
          ),
        /changed after final approval/,
      );
      assert.deepEqual(rows(target.value), ["live", "out-of-band"]);
    } finally {
      held?.close();
    }
  } else if (mode.startsWith("out-of-band:")) {
    const boundary = mode.split(":")[1];
    const image = await snapshot();
    const target = await seed({
      step(step) {
        if (step === boundary)
          rawWrite("INSERT INTO entries VALUES ('out-of-band')");
      },
    });
    assert.throws(
      () =>
        target.value.restoreImage(
          image,
          () => {},
          () => {},
          () => {},
        ),
      /changed after final approval/,
    );
    assert.deepEqual(rows(target.value), ["live", "out-of-band"]);
  } else if (mode === "restore") {
    const image = await snapshot();
    const target = await seed();
    let prepared = false;
    target.value.restoreImage(
      image,
      () => {},
      () => {
        prepared = true;
      },
      () => {},
    );
    assert.equal(prepared, true);
    assert.deepEqual(rows(target.value), ["snapshot"]);
    assert.equal(target.value.get("PRAGMA journal_mode").journal_mode, "wal");
    await target.close();
    assert.deepEqual(sidecars(), []);
    assert.equal(journalBytes(), "2/2");
  } else throw new Error(`unknown mode ${mode}`);
  console.log(`PASS ${mode}`);
} finally {
  for (const handle of handles.reverse()) await handle.close();
  rmSync(directory, { recursive: true, force: true });
}
