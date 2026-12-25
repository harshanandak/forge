import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { SqlDatabase } from "../../../src/ports/store.ts";
import type { FilesystemProbe } from "../../../src/adapters/store-sqlite/filesystem.ts";
import { rawStoreReply } from "../../../src/adapters/store-sqlite/file-ops.ts";
import {
  createSqliteStore,
  readStoreCopy,
  StoreRestoringError,
} from "../../../src/adapters/store-sqlite/index.ts";
import {
  readStoreCopy as readLocalCopy,
  runRawCopy,
} from "../../../src/assembly/store-copy.ts";

const windowsLocksSharedMemory = process.platform === "win32";

const sequence = (copy: SqlDatabase) =>
  Number(copy.get("SELECT sequence FROM state_retention")?.sequence);

function fixture() {
  const root = fs.mkdtempSync(join(tmpdir(), "store-copy-"));
  const path = join(root, "store.sqlite");
  const db = new Database(path);
  db.exec("CREATE TABLE state_retention(sequence INTEGER NOT NULL)");
  db.exec("INSERT INTO state_retention VALUES(42)");
  return {
    db,
    path,
    root,
    read: () => readStoreCopy(path, sequence, runRawCopy),
    [Symbol.dispose]() {
      db.close(true);
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test("a WAL store opens after its last connection closes", async () => {
  using f = fixture();
  f.db.exec("PRAGMA journal_mode=WAL");
  f.db.exec("UPDATE state_retention SET sequence=43");
  expect(fs.existsSync(f.path + "-wal")).toBe(true);
  f.db.close(true);
  expect(fs.readdirSync(f.root)).toEqual(["store.sqlite"]);
  expect(await f.read()).toBe(43);
}, 10000);

test.each(["DELETE", "WAL"])(
  "a read keeps this process's open %s transaction locked against another process",
  async (mode) => {
    using f = fixture();
    f.db.exec("PRAGMA journal_mode=" + mode);
    const rival = () => {
      const run = Bun.spawnSync([
        process.execPath,
        "-e",
        `const { Database } = require("bun:sqlite");
const db = new Database(process.argv[1]);
try {
  db.exec("UPDATE state_retention SET sequence=sequence+100");
  console.log("written");
} catch (error) {
  console.log(error.code);
}`,
        f.path,
      ]);
      return run.stdout.toString().trim();
    };
    f.db.exec("BEGIN IMMEDIATE; UPDATE state_retention SET sequence=43");
    expect(rival()).toBe("SQLITE_BUSY");
    const read = readLocalCopy(f.path, sequence);
    if (windowsLocksSharedMemory && mode === "WAL")
      await expect(read).rejects.toMatchObject({ code: "EBUSY" });
    else expect(await read).toBe(42);
    expect(rival()).toBe("SQLITE_BUSY");
    f.db.exec("COMMIT");
    expect(rival()).toBe("written");
    expect(await readLocalCopy(f.path, sequence)).toBe(143);
  },
  20000,
);

test.skipIf(process.platform !== "win32")(
  "a Windows read starts no helper process",
  async () => {
    using f = fixture();
    const runtime = process.execPath;
    using _runtime = {
      [Symbol.dispose]() {
        process.execPath = runtime;
      },
    };
    process.execPath = join(f.root, "absent.exe");
    expect(await readLocalCopy(f.path, sequence)).toBe(42);
  },
  10000,
);

test("a refused read leaves the store free to rename and delete", async () => {
  using f = fixture();
  await expect(
    readLocalCopy(f.path, () => {
      throw new Error("refused by the reader");
    }),
  ).rejects.toThrow("refused by the reader");
  f.db.close(true);
  const moved = join(f.root, "moved.sqlite");
  fs.renameSync(f.path, moved);
  fs.rmSync(moved);
  expect(fs.readdirSync(f.root)).toEqual([]);
}, 10000);

test("the helper and the direct read give the same replies", () => {
  using f = fixture();
  const absent = join(f.root, "absent.sqlite");
  const cases: [path: string, ...copy: string[]][] = [
    [f.path],
    [absent],
    [absent, join(f.root, "copy.sqlite")],
    [f.path, join(f.root, "absent", "copy.sqlite")],
    [f.path, f.path],
  ];
  for (const [path, ...copy] of cases)
    expect(runRawCopy(path, ...copy)).toMatchObject({
      status: 0,
      stdout: rawStoreReply(path, copy[0]),
    });
}, 10000);

test("a store replaced during the read is refused", async () => {
  using f = fixture();
  using other = fixture();
  f.db.close(true);
  other.db.close(true);
  await expect(
    readStoreCopy(f.path, () => fs.renameSync(other.path, f.path), runRawCopy),
  ).rejects.toBeInstanceOf(StoreRestoringError);
}, 10000);

test.each(["counter", "lock"])(
  "copy refuses a concurrent %s change",
  async (kind) => {
    using f = fixture();
    const instant = new Date("2026-01-01T00:00:00.000Z");
    fs.utimesSync(f.path, instant, instant);
    const before = fs.statSync(f.path, { bigint: true });
    let changed = false;
    await expect(
      readStoreCopy(
        f.path,
        () => true,
        (...paths) => {
          const copied = runRawCopy(...paths);
          if (changed) return copied;
          changed = true;
          if (kind === "lock") fs.writeFileSync(f.path + ".restore-lock", "");
          else {
            f.db.exec("UPDATE state_retention SET sequence=43");
            fs.utimesSync(f.path, instant, instant);
          }
          return copied;
        },
      ),
    ).rejects.toThrow();
    expect(changed).toBe(true);
    const after = fs.statSync(f.path, { bigint: true });
    expect([after.size, after.mtimeNs]).toEqual([before.size, before.mtimeNs]);
  },
  10000,
);

test("copy refuses a concurrent same-size closed-WAL commit with restored timestamps", async () => {
  using f = fixture();
  f.db.exec("PRAGMA journal_mode=WAL; UPDATE state_retention SET sequence=42");
  f.db.close(true);
  expect(fs.existsSync(f.path + "-wal")).toBe(false);
  const instant = new Date("2026-01-01T00:00:00.000Z");
  fs.utimesSync(f.path, instant, instant);
  const before = fs.statSync(f.path, { bigint: true });
  const beforeCounter = fs.readFileSync(f.path).readUInt32BE(24);
  let changed = false;
  await expect(
    readStoreCopy(
      f.path,
      () => true,
      (...paths) => {
        const copied = runRawCopy(...paths);
        if (changed) return copied;
        changed = true;
        const writer = new Database(f.path);
        try {
          writer.exec("UPDATE state_retention SET sequence=43");
        } finally {
          writer.close(true);
        }
        expect(fs.existsSync(f.path + "-wal")).toBe(false);
        fs.utimesSync(f.path, instant, instant);
        return copied;
      },
    ),
  ).rejects.toBeInstanceOf(StoreRestoringError);
  expect(changed).toBe(true);
  const after = fs.statSync(f.path, { bigint: true });
  expect([after.size, after.mtimeNs]).toEqual([before.size, before.mtimeNs]);
  expect(fs.readFileSync(f.path).readUInt32BE(24)).toBe(beforeCounter);
}, 10000);

test.each([
  ["replaced", "before the baseline stamp", 1],
  ["replaced", "after the baseline stamp", 2],
  ["deleted", "after the baseline stamp", 2],
])(
  "a store %s %s is refused",
  async (change, _, at) => {
    using f = fixture();
    using other = fixture();
    f.db.close(true);
    other.db.close(true);
    let calls = 0;
    await expect(
      readStoreCopy(
        f.path,
        () => true,
        (...paths) => {
          if (++calls === at) {
            if (change === "deleted") fs.unlinkSync(f.path);
            else fs.renameSync(other.path, f.path);
          }
          return runRawCopy(...paths);
        },
      ),
    ).rejects.toBeInstanceOf(StoreRestoringError);
    expect(calls).toBeGreaterThanOrEqual(at);
  },
  10000,
);

function recordingGuard(refuse?: string) {
  const events: string[] = [];
  let directory = "";
  const record = (event: string) => {
    events.push(event);
    if (event === refuse) throw new Error("injected guard refusal");
  };
  return {
    events,
    copyFolder: () => directory,
    security: {
      directory(path: string, created?: boolean) {
        directory = path;
        record(`directory ${created ? "created" : "borrowed"}`);
      },
      file(path: string) {
        expect(dirname(path)).toBe(directory);
        record(`file ${basename(path)}`);
      },
    },
    run: (...paths: readonly string[]) => {
      if (paths[1] !== undefined) record(`copy ${basename(paths[1])}`);
      return runRawCopy(...paths);
    },
  };
}

test("the copy folder is guarded before any copy and every copied file is guarded", async () => {
  using f = fixture();
  f.db.exec("PRAGMA journal_mode=WAL");
  f.db.exec("UPDATE state_retention SET sequence=43");
  const guard = recordingGuard();
  await readStoreCopy(f.path, () => true, guard.run, guard.security);
  expect(guard.events).toEqual([
    "directory created",
    "copy state.sqlite",
    "file state.sqlite",
    "copy state.sqlite-wal",
    "file state.sqlite-wal",
    "copy state.sqlite-shm",
    "file state.sqlite-shm",
  ]);
  expect(fs.existsSync(guard.copyFolder())).toBe(false);
}, 10000);

test.each(["directory created", "file state.sqlite", "file state.sqlite-wal"])(
  "a guard refusal at %s stops the read and removes the copy",
  async (refuse) => {
    using f = fixture();
    f.db.exec("PRAGMA journal_mode=WAL");
    f.db.exec("UPDATE state_retention SET sequence=43");
    const guard = recordingGuard(refuse);
    let read = false;
    await expect(
      readStoreCopy(
        f.path,
        () => {
          read = true;
        },
        guard.run,
        guard.security,
      ),
    ).rejects.toThrow("injected guard refusal");
    expect(read).toBe(false);
    expect(guard.events.at(-1)).toBe(refuse);
    expect(guard.copyFolder()).not.toBe("");
    expect(fs.existsSync(guard.copyFolder())).toBe(false);
  },
  10000,
);

function useEnv(name: string, value: string) {
  const previous = process.env[name];
  process.env[name] = value;
  return {
    [Symbol.dispose]() {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    },
  };
}

test("a restore completing between the lock check and identity check is refused", async () => {
  using f = fixture();
  using other = fixture();
  f.db.close(true);
  other.db.close(true);
  let restored = false;
  await expect(
    readStoreCopy(f.path, () => true, runRawCopy, undefined, {
      step(name) {
        if (name !== "restore-lock-checked") return;
        const lock = f.path + ".restore-lock";
        fs.writeFileSync(lock, "");
        fs.renameSync(other.path, f.path);
        fs.unlinkSync(lock);
        restored = true;
      },
    }),
  ).rejects.toBeInstanceOf(StoreRestoringError);
  expect(restored).toBe(true);
}, 10000);

test("a source under a cloud root gets the same refusal as open", async () => {
  using f = fixture();
  using _env = useEnv("OneDrive", f.root);
  const opened = await createSqliteStore(f.root).open({
    path: f.path,
    readOnly: true,
  });
  if (opened.ok) {
    await opened.handle.close();
    throw new Error("Expected open refusal");
  }
  let runs = 0;
  let read = false;
  const error = await readStoreCopy(
    f.path,
    () => {
      read = true;
      return 1;
    },
    (...paths) => {
      runs++;
      return runRawCopy(...paths);
    },
  ).then(
    () => undefined,
    (failure: unknown) => failure,
  );
  expect(error).toBeInstanceOf(Error);
  expect(String(error)).toBe(opened.unavailable.reason);
  expect(String(error)).toContain("cloud");
  expect(runs).toBe(0);
  expect(read).toBe(false);
}, 10000);

test("a source on a network filesystem gets the same refusal as open", async () => {
  using f = fixture();
  const probed: string[] = [];
  const filesystem: FilesystemProbe = {
    platform: "linux",
    statfs(parent) {
      probed.push(parent);
      return { type: 0x6969 };
    },
    realpath: () => "Z:\\state",
  };
  const opened = await createSqliteStore(f.root, { filesystem }).open({
    path: f.path,
    readOnly: true,
  });
  if (opened.ok) {
    await opened.handle.close();
    throw new Error("Expected open refusal");
  }
  probed.length = 0;
  let runs = 0;
  let read = false;
  const error = await readStoreCopy(
    f.path,
    () => {
      read = true;
      return 1;
    },
    (...paths) => {
      runs++;
      return runRawCopy(...paths);
    },
    undefined,
    { filesystem },
  ).then(
    () => undefined,
    (failure: unknown) => failure,
  );
  expect(error).toBeInstanceOf(Error);
  expect(String(error)).toBe(opened.unavailable.reason);
  expect(String(error)).toContain("network");
  expect(probed).toEqual([fs.realpathSync(f.root)]);
  expect(runs).toBe(0);
  expect(read).toBe(false);
}, 10000);

test("a normal local source reads cleanly with no filesystem warning", async () => {
  using f = fixture();
  const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    expect(await f.read()).toBe(42);
    expect(stderr).not.toHaveBeenCalled();
  } finally {
    stderr.mockRestore();
  }
}, 10000);
