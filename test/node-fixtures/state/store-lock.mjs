import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  fstatSync,
  statSync,
  readdirSync,
  linkSync,
  renameSync,
  unlinkSync,
  existsSync,
  writeFileSync,
} from "node:fs";
import {
  createSqliteStore,
  loadBinding,
} from "../../../src/adapters/store-sqlite/index.ts";
import {
  withoutAuthorityBusyWait,
  openAuthorityLock,
  openDeviceTrustReadGuard,
} from "../../../src/adapters/store-sqlite/authority-lock.ts";

import {
  acquireFile,
  releaseFile,
} from "../../../src/adapters/store-sqlite/file-ops.ts";

const mode = process.argv[2];
const root = process.cwd();
const path =
  mode === "trust" || mode === "trust-writer" ? "trust.sqlite.lock" : "live.db";
const connect = await loadBinding();
const store = (step) => createSqliteStore(root, { step });
const insert = "INSERT INTO entries VALUES ('rival')";
function waitFor(file) {
  const start = performance.now();
  while (!existsSync(file)) {
    assert.ok(performance.now() - start < 3000, file);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
}
if (mode === "hold" || mode === "hold-journal") {
  const db = connect(path, false);
  try {
    if (mode === "hold") db.exec("PRAGMA journal_mode=MEMORY");
    db.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE; " + insert);
    writeFileSync("ready", "");
    waitFor("release");
    db.exec("COMMIT");
    writeFileSync("committed", "");
  } catch (error) {
    if (error.code !== "SQLITE_BUSY" && error.errcode !== 5) throw error;
    writeFileSync("busy", "");
  } finally {
    db.close();
    writeFileSync("done", "");
  }
} else if (mode === "writer") {
  const result = await store().open({ path, readOnly: false });
  if (!result.ok) console.log(result.unavailable.reason);
  else {
    try {
      result.handle.value.run(insert);
      console.log("committed");
    } catch (error) {
      console.log(error.code);
    } finally {
      await result.handle.close();
    }
  }
} else if (mode === "sqlite" || mode === "trust-writer") {
  const db = connect(path, false);
  try {
    db.exec(
      "PRAGMA busy_timeout=0; BEGIN IMMEDIATE; " +
        (mode === "trust-writer" ? "CREATE TABLE entries(value TEXT); " : "") +
        insert +
        "; COMMIT",
    );
    console.log("committed");
  } catch (error) {
    if (error.code !== "SQLITE_BUSY" && error.errcode !== 5) throw error;
    console.log("busy");
  } finally {
    db.close();
  }
} else {
  const rival = () => {
    const run = spawnSync(
      process.execPath,
      [
        import.meta.filename,
        mode === "forge"
          ? "writer"
          : mode === "trust"
            ? "trust-writer"
            : "sqlite",
      ],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  writeFileSync(path, "", { mode: 0o600 });
  const db = connect(path, false);
  if (mode !== "trust")
    db.exec(
      "CREATE TABLE entries(value TEXT); INSERT INTO entries VALUES ('original')",
    );
  db.close();
  if (["statement", "failed", "link", "replaced"].includes(mode)) {
    const original = statSync(path, { bigint: true });
    const descriptors = () =>
      readdirSync("/dev/fd").filter((name) => {
        try {
          const info = fstatSync(Number(name), { bigint: true });
          return info.dev === original.dev && info.ino === original.ino;
        } catch (error) {
          if (error.code !== "EBADF") throw error;
          return false;
        }
      });
    const holder = connect(path, false);
    holder.exec("BEGIN IMMEDIATE");
    assert.ok(descriptors().length);
    const statement = holder.prepare("SELECT * FROM entries");
    statement.get();
    if (mode === "link") linkSync(path, "alias");
    const reopened = await store((step) => {
      if (step === "connected" && mode === "failed")
        throw new Error("injected open failure");
      if (step === "opening" && mode === "replaced") {
        renameSync(path, "prior");
        writeFileSync(path, "", { mode: 0o600 });
      }
    }).open({ path, readOnly: true });
    if (mode === "replaced") renameSync("prior", path);
    if (mode === "link") unlinkSync("alias");
    if (reopened.ok) await reopened.handle.close();
    assert.equal(reopened.ok, mode === "statement");
    if (mode === "failed")
      assert.match(reopened.unavailable.reason, /injected open failure/);
    assert.equal(rival(), "busy");
    holder.close();
    assert.equal(descriptors().length, 0);
    assert.throws(() => statement.get());
    assert.equal(rival(), "committed");
  } else if (mode === "sidecar") {
    const first = connect(path, false);
    first.exec("PRAGMA journal_mode=WAL; INSERT INTO entries VALUES ('wal')");
    releaseFile(acquireFile(path + "-shm"));
    const second = connect(path, false);
    second.exec("BEGIN IMMEDIATE");
    first.close();
    assert.equal(rival(), "busy");
    second.exec("ROLLBACK");
    second.close();
    assert.equal(rival(), "committed");
  } else if (mode === "trust") {
    const lock = await openAuthorityLock(root, { scope: "device-trust" });
    const guard = await openDeviceTrustReadGuard(root);
    const exit = lock.enter(() => {});
    try {
      try {
        withoutAuthorityBusyWait(guard)();
      } catch (error) {
        assert.match(error.message, /trust|authority/i);
      }
      assert.equal(rival(), "busy");
    } finally {
      exit();
      lock.close();
    }
  } else if (["restore", "forge", "held", "journal"].includes(mode)) {
    let outcome;
    const result = await store((step) => {
      if (step === "fenced" && (mode === "held" || mode === "journal")) {
        spawn(
          process.execPath,
          [import.meta.filename, mode === "held" ? "hold" : "hold-journal"],
          { stdio: "inherit" },
        );
        const start = performance.now();
        while (!existsSync("ready") && !existsSync("done")) {
          assert.ok(performance.now() - start < 3000);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        }
        outcome = existsSync("busy") ? "busy" : "pending";
      } else if (step === "fenced") outcome = rival();
      if (step === "renamed" && outcome === "pending")
        writeFileSync("release", "");
    }).open({ path, readOnly: false });
    assert.ok(result.ok);
    const target = result.handle.value;
    try {
      const image = target.exportImage();
      let failure;
      try {
        target.restoreImage(
          image,
          () => {},
          () => {},
          () => {},
        );
      } catch (error) {
        failure = error.message;
      }
      if (outcome === "pending") {
        writeFileSync("release", "");
        waitFor("done");
        if (existsSync("committed")) outcome = "committed";
      }
      const rows = target
        .all("SELECT value FROM entries")
        .map((row) => row.value);
      assert.deepEqual(
        { outcome, rows, failure },
        {
          outcome:
            mode === "forge"
              ? "StoreRestoringError: Store is fenced for restore"
              : "busy",
          rows: ["original"],
          failure: undefined,
        },
      );
    } finally {
      await result.handle.close();
    }
  } else {
    const holder = connect(path, false);
    holder.exec("BEGIN IMMEDIATE");
    try {
      if (mode === "verify") {
        holder.exec("UPDATE entries SET value='pending'");
        assert.ok(existsSync(path + "-journal"));
      }
      const result = await store().open({
        path,
        readOnly: mode === "readonly",
        ...(mode === "verify"
          ? { verifyExisting: (db) => db.all("SELECT * FROM entries") }
          : {}),
      });
      if (result.ok) await result.handle.close();
      assert.equal(rival(), "busy");
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
  }
}
