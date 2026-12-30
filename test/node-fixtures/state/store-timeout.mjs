import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";

const directory = mkdtempSync(join(tmpdir(), "forge-timeout-"));
const store = createSqliteStore(directory);
const options = {
  path: join(directory, "state.sqlite"),
  readOnly: false,
  busyTimeoutMs: 1000,
};
const handles = [];
async function open() {
  const result = await store.open(options);
  if (!result.ok) throw new Error(result.unavailable.reason);
  handles.push(result.handle);
  return result.handle.value;
}
try {
  const db = await open();

  const timeout = () => Number(db.get("PRAGMA busy_timeout").timeout);
  const write = () => db.exec("INSERT INTO entries VALUES (1)");
  db.exec("CREATE TABLE entries (id INTEGER)");
  const holder = await open();
  db.exec("PRAGMA busy_timeout=0");
  holder.transaction(() => {
    const start = performance.now();
    assert.throws(write, /locked|busy/i);
    assert.ok(performance.now() - start < 500);
  });
  assert.equal(timeout(), 0);
  assert.equal(timeout(), 0);
  db.exec("PRAGMA busy_timeout=37");
  write();
  assert.equal(timeout(), 37);
  holder.transaction(() => assert.throws(write, /locked|busy/i));
  assert.equal(timeout(), 37);
  assert.throws(
    () =>
      db.transaction(() => {
        write();
        throw new Error("abort");
      }),
    /abort/,
  );
  assert.equal(timeout(), 37);
  assert.throws(
    () =>
      db.withoutBusyWait(() => {
        assert.equal(timeout(), 0);
        write();
        throw new Error("no wait abort");
      }),
    /no wait abort/,
  );
  assert.equal(timeout(), 37);
  db.withoutBusyWait(() => {
    assert.equal(timeout(), 0);
    holder.transaction(() => assert.throws(write, /locked|busy/i));
    assert.equal(timeout(), 0);
  });
  assert.equal(timeout(), 37);
} finally {
  for (const handle of handles.reverse()) await handle.close();
  rmSync(directory, { recursive: true, force: true });
}
