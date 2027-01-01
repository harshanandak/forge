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
  if (process.argv.includes("faults")) await faults(db, holder, write);
  else if (process.argv[2])
    await resetFault(db, holder, write, process.argv[2]);
} finally {
  for (const handle of handles.reverse()) await handle.close();
  rmSync(directory, { recursive: true, force: true });
}

async function faults(db, holder, write) {
  const { DatabaseSync } = await import("node:sqlite");
  const { mock } = await import("node:test");
  const { syncBuiltinESMExports } = await import("node:module");
  const { default: fs } = await import("node:fs");
  const { createHash } = await import("node:crypto");
  const path = fs.realpathSync(options.path);
  const key = process.platform === "win32" ? path.toLowerCase() : path;
  const signal = join(
    tmpdir(),
    `forge-${process.getuid?.() ?? "user"}-${createHash("sha256").update(key).digest("hex")}.waiting`,
  );
  const cases = [];
  function check(name, run) {
    try {
      run();
    } catch (error) {
      cases.push(new Error(name, { cause: error }));
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
      rmSync(signal, { force: true });
    }
  }
  db.exec("PRAGMA busy_timeout=100");
  holder.exec("PRAGMA busy_timeout=0");
  for (const name of ["budget", "sleep"])
    check(name, () => {
      fs.writeFileSync(signal, "");
      const recent = Date.now() / 1000 - 1;
      fs.utimesSync(signal, recent, recent);
      let now = 0;
      const sleeps = [];
      mock.method(performance, "now", () => now);
      mock.method(Atomics, "wait", (_a, _b, _c, ms) => {
        sleeps.push(now + ms);
        now += ms + (now === 0 && name === "sleep" ? 0.5 : 0);
        return "timed-out";
      });
      write();
      assert.ok(sleeps.length);
      assert.ok(sleeps.at(-1) <= 50, String(sleeps.at(-1)));
    });
  const platform = process.platform;
  const marker = join(directory, "sync-marker");
  try {
    Object.defineProperty(process, "platform", { value: "linux" });
    mock.method(fs, "fsyncSync", () => {
      throw new Error("sync");
    });
    const open = fs.openSync;
    mock.method(fs, "openSync", (path, ...args) =>
      open(path === directory ? options.path : path, ...args),
    );
    syncBuiltinESMExports();
    const { announceWait } =
      await import("../../../src/adapters/store-sqlite/file-ops.ts?sync");
    check("sync", () => {
      const withdraw = announceWait(marker);
      withdraw();
      assert.equal(fs.existsSync(marker), false);
    });
    check("failed marker stat closes once", () => {
      let fd,
        closes = 0;
      const openMarker = fs.openSync,
        close = fs.closeSync,
        stat = fs.fstatSync;
      mock.method(fs, "openSync", (...args) => (fd = openMarker(...args)));
      mock.method(fs, "fstatSync", (...args) => {
        if (args[0] === fd) throw new Error("stat");
        return stat(...args);
      });
      mock.method(fs, "closeSync", (handle) => {
        if (handle !== fd) return close(handle);
        closes++;
        close(handle);
        throw new Error("close");
      });
      syncBuiltinESMExports();
      try {
        announceWait(signal)();
        assert.ok(fd !== undefined);
        assert.equal(closes, 1);
      } finally {
        if (fd !== undefined && !closes) close(fd);
      }
    });
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
  }
  const exec = DatabaseSync.prototype.exec;
  check("retry failed restoration", () => {
    const primary = new Error("begin");
    const restore = new Error("restore");
    let failed = false,
      restored = false;
    holder.transaction(() => {
      mock.method(DatabaseSync.prototype, "exec", function (sql) {
        if (!failed && sql === "BEGIN IMMEDIATE") {
          failed = true;
          throw primary;
        }
        if (failed && !restored && sql === "PRAGMA busy_timeout=100") {
          restored = true;
          throw restore;
        }
        return exec.call(this, sql);
      });
      assert.throws(write, (error) => error === primary);
      const start = performance.now();
      assert.throws(write, /locked|busy/i);
      assert.ok(performance.now() - start >= 50);
      assert.equal(primary.cause, restore);
    });
    assert.equal(Number(db.get("PRAGMA busy_timeout").timeout), 100);
  });
  check("retry restoration after acquiring the lock", () => {
    const other = new DatabaseSync(options.path);
    const restore = new Error("restore");
    let acquired = false,
      failed = false,
      attempts = 0;
    try {
      mock.method(DatabaseSync.prototype, "exec", function (sql) {
        if (acquired && !failed && sql === "PRAGMA busy_timeout=100") {
          failed = true;
          throw restore;
        }
        if (sql === "BEGIN IMMEDIATE") {
          if (failed && ++attempts === 2) exec.call(other, "ROLLBACK");
          exec.call(this, sql);
          acquired = true;
          return;
        }
        return exec.call(this, sql);
      });
      assert.throws(write, (error) => error === restore);
      exec.call(other, "PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
      write();
      assert.equal(attempts, 2);
      assert.equal(Number(db.get("PRAGMA busy_timeout").timeout), 100);
    } finally {
      other.close();
    }
  });
  for (const fault of [
    "extended",
    "lstatSync",
    "restore",
    "closeSync",
    "fstatSync",
  ]) {
    for (const busy of [true, false]) {
      db.exec("PRAGMA busy_timeout=100");
      check(fault + busy, () => {
        let attempts = 0,
          injected = false,
          sqliteError,
          marker;
        const open = fs.openSync;
        mock.method(fs, "openSync", (...args) => {
          const fd = open(...args);
          if (args[0] === signal) marker = fd;
          return fd;
        });
        if (fault.endsWith("Sync")) {
          const original = fs[fault];
          mock.method(fs, fault, (...args) => {
            const result = original(...args);
            if (
              attempts === (fault === "fstatSync" ? 1 : 2) &&
              !injected &&
              args[0] === (fault === "lstatSync" ? signal : marker)
            ) {
              injected = true;
              throw new Error(fault);
            }
            return result;
          });
        }
        syncBuiltinESMExports();
        mock.method(DatabaseSync.prototype, "exec", function (sql) {
          if (sql === "BEGIN IMMEDIATE" && ++attempts === 1)
            throw Object.assign(new Error("first"), {
              errcode: fault === "extended" ? 517 : 5,
            });
          if (
            fault === "restore" &&
            attempts === 2 &&
            sql === "PRAGMA busy_timeout=100"
          ) {
            injected = true;
            throw new Error("restore");
          }
          try {
            return exec.call(this, sql);
          } catch (error) {
            sqliteError = error;
            throw error;
          }
        });
        const run = () => {
          attempts = 0;
          if (busy)
            assert.throws(
              write,
              (error) =>
                error === sqliteError && /locked|busy/i.test(error.message),
            );
          else if (fault === "restore") assert.throws(write, /restore/);
          else write();
          assert.equal(attempts, 2);
          if (fault !== "extended") assert.ok(injected);
        };
        if (busy) {
          attempts = 10;
          holder.transaction(run);
        } else run();
        mock.restoreAll();
        syncBuiltinESMExports();
        holder.exec("INSERT INTO entries VALUES (2)");
      });
    }
  }
  const broken = await open();
  broken.exec("PRAGMA busy_timeout=100");
  check("close when the lock cannot be given back", () => {
    const restore = new Error("restore");
    const rollback = new Error("rollback");
    let acquired = false;
    mock.method(DatabaseSync.prototype, "exec", function (sql) {
      if (acquired && sql === "PRAGMA busy_timeout=100") throw restore;
      if (acquired && sql === "ROLLBACK") throw rollback;
      const result = exec.call(this, sql);
      if (sql === "BEGIN IMMEDIATE") acquired = true;
      return result;
    });
    const insert = () => broken.exec("INSERT INTO entries VALUES (3)");
    assert.throws(insert, (error) => error === restore);
    assert.equal(restore.cause, rollback);
    mock.restoreAll();
    holder.withoutBusyWait(() => holder.exec("INSERT INTO entries VALUES (4)"));
    assert.throws(insert, /Store is closed/);
  });
  if (cases.length) throw new AggregateError(cases, "writer faults");
}

async function resetFault(db, holder, write, fault) {
  const prototype = process.versions.bun
    ? (await import("bun:sqlite")).Database.prototype
    : (await import("node:sqlite")).DatabaseSync.prototype;
  const { exec } = prototype;
  const reset = new Error("reset");
  const closing = new Error("close");
  const fatal = fault === "statement" || fault === "close";
  if (fault === "readSnapshot")
    db.exec(
      "CREATE TABLE state_store_generation AS SELECT 1 AS id, lower(hex(randomblob(16))) AS identity, 1 AS generation",
    );
  const statement = db.prepare("SELECT 1");
  let failed = false;
  let connection;
  prototype.exec = function (sql) {
    if (!failed && sql === "PRAGMA busy_timeout=37") {
      failed = true;
      connection = this;
      if (fault === "close") {
        const close = connection.close.bind(connection);
        connection.close = () => {
          close();
          throw closing;
        };
      }
      throw reset;
    }
    if (fatal && sql === "ROLLBACK") throw new Error("rollback");
    return exec.call(this, sql);
  };
  try {
    assert.throws(
      fatal ? write : () => db.withoutBusyWait(() => {}),
      (error) => error === reset,
    );
    if (fatal) {
      if (fault === "close") assert.equal(reset.cause.cause, closing);
      holder.withoutBusyWait(() =>
        holder.exec("INSERT INTO entries VALUES (4)"),
      );
      assert.throws(() => statement.all(), /Store is closed/);
    } else {
      const wait = () => {
        const query = connection.prepare("PRAGMA busy_timeout");
        try {
          return Number(query.get().timeout);
        } finally {
          query.finalize?.();
        }
      };
      if (fault === "exportImage") db.exportImage();
      else
        db[fault](() =>
          assert.equal(wait(), fault === "readSnapshot" ? 37 : 0),
        );
      assert.equal(wait(), 37);
    }
  } finally {
    prototype.exec = exec;
    if (!fatal) statement.all();
  }
}
