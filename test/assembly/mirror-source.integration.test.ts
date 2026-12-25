import fs from "node:fs";
import {
  readStoreCopy,
  StoreRestoringError,
} from "../../src/adapters/store-sqlite/index.ts";
import { probeExecutable } from "../../src/adapters/process/probe.ts";
import { stateMigrations } from "../../src/core/state/migrations.ts";
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { inspect } from "node:util";
import {
  readMirrorSource,
  mirrorDelta,
} from "../../src/assembly/mirror-source.ts";

const approved = { id: "local", projectId: "forge" };
const at = "2026-01-01T00:00:00.000Z";
const actor = { kind: "human", id: "owner" };
const work = "forge/work";
const memory = "forge/memory";
const note = { text: "remember", tags: [], links: [], previous: [] };
const issue = {
  id: "work-1",
  title: "first",
  labels: [],
  dependsOn: [],
  createdAt: at,
  status: "open",
};

function fixture(through = stateMigrations.length) {
  const root = mkdtempSync(join(tmpdir(), "mirror-"));
  const path = join(root, "store.sqlite");
  const db = new Database(path);
  db.exec("CREATE TABLE state_migrations(id TEXT PRIMARY KEY NOT NULL)");
  for (const migration of stateMigrations.slice(0, through)) {
    for (const sql of migration.statements) db.exec(sql);
    db.run("INSERT INTO state_migrations VALUES(?)", [migration.id]);
  }
  if (through >= 6) db.exec("UPDATE state_retention SET sequence=42");
  const insert = db.prepare(
    "INSERT OR REPLACE INTO state_records VALUES(?,?,?,?)",
  );
  function put(
    namespace: string,
    key: string,
    value: unknown,
    revision = 1,
    updatedAt = at,
  ) {
    insert.run(
      namespace,
      key,
      revision,
      JSON.stringify({
        namespace,
        key,
        value,
        revision,
        updatedAt,
        updatedBy: actor,
      }),
    );
  }
  put("forge/core-project", "identity", approved);
  return {
    db,
    path,
    root,
    put,
    read: (project = approved) => readMirrorSource(path, project),
    rows: () =>
      db.query("SELECT * FROM state_records ORDER BY namespace,key").all(),
    [Symbol.dispose]() {
      insert.finalize();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("only issue records survive a mixed snapshot and non-issues are counted as excluded", async () => {
  using f = fixture();
  f.put(work, "issue:work-1", { ...issue, body: "keep for filter scan" });
  f.put(work, "slots:work-1", { count: 2, next: 0 });
  f.put(work, "comment:work-1:1", {
    id: issue.id,
    body: "update",
  });
  f.put(work, "link:work-1:1", {
    id: issue.id,
    relation: "source",
    url: "https://example.org",
  });
  f.put(memory, "note/000000001", note);
  f.put(memory, "note/000000002", { ...note, scope: "general" });
  f.put(memory, "decision/000000001", {
    id: "D1",
    number: 1,
    title: "choice",
    text: "yes",
    status: "adopted",
  });
  f.put(memory, "transfer/1", {});
  f.put(memory, "meta/note-counter", 3);
  f.put("forge/check", "runs/1", {});
  f.db.run("INSERT INTO state_leases VALUES(?,?,?,?)", [
    work,
    "issue:work-1",
    8,
    JSON.stringify({
      subject: "issue:work-1",
      expiresAt: "2027-01-01T00:00:00.000Z",
      generation: 8,
      holder: { actor, session: { id: "private" } },
    }),
  ]);
  const result = await f.read();
  expect([...result.records.keys()]).toEqual([work + "/issue:work-1"]);
  expect(result.records.get(work + "/issue:work-1")).toEqual({
    updatedAt: at,
    value: { ...issue, body: "keep for filter scan" },
  });
  expect(result.excluded.get(work + "/comment")).toBe(1);
  expect(result.excluded.get(work + "/link")).toBe(1);
  expect(result.excluded.get(memory + "/note")).toBe(2);
  expect(result.excluded.get(memory + "/decision")).toBe(1);
  expect(result.excluded.get(work + "/lease")).toBe(1);
  expect(result.excluded.get(work + "/slots")).toBe(1);
  expect(result.eventHighWaterMark).toBe(42);
  expect((await f.read()).sourceDigest).toBe(result.sourceDigest);
}, 10000);

test("mismatched approval and unknown families fail without disclosing bodies", async () => {
  using f = fixture();
  await expect(f.read({ ...approved, id: "other" })).rejects.toThrow(
    "Project identity mismatch",
  );
  f.put(work, "future:private", { text: "secret" });
  await expect(f.read()).rejects.toThrow(
    /^Invalid mirror family unknown-[a-f0-9]{12}$/,
  );
  f.db.run("DELETE FROM state_records WHERE namespace=?", [work]);
  f.put("private-namespace", "private", {});
  await expect(f.read()).rejects.toThrow(
    /^Invalid mirror family unknown-[a-f0-9]{12}$/,
  );
  f.db.run("DELETE FROM state_records WHERE namespace=?", [
    "private-namespace",
  ]);
  f.db.run("INSERT INTO state_leases VALUES(?,?,?,?)", [
    "private-namespace",
    "issue:work-1",
    1,
    JSON.stringify({
      subject: "issue:work-1",
      expiresAt: "2027-01-01T00:00:00.000Z",
      generation: 1,
      holder: { actor, session: { id: "private" } },
    }),
  ]);
  await expect(f.read()).rejects.toThrow(
    /^Invalid mirror family unknown-[a-f0-9]{12}$/,
  );
}, 10000);

test("a reader leaves records unchanged and sees only committed data during a write", async () => {
  using f = fixture();
  const before = f.rows();
  const beforeFiles = () =>
    readdirSync(f.root).map((name) => [name, readFileSync(join(f.root, name))]);
  const snapshotBefore = beforeFiles();
  await f.read();
  expect(f.rows()).toEqual(before);
  expect(beforeFiles()).toEqual(snapshotBefore);
  f.db.exec("BEGIN IMMEDIATE");
  f.put(work, "issue:work-1", issue);
  const during = f.rows();
  expect((await f.read()).records.size).toBe(0);
  expect(f.rows()).toEqual(during);
  f.db.exec("COMMIT");
  expect((await f.read()).records.size).toBe(1);
}, 10000);

test("inventory detects edits, close, delete, older restore and same revision rebuild without events", async () => {
  using f = fixture();
  const key = "issue:work-1";
  const id = work + "/" + key;
  f.put(work, key, issue);
  const initial = await f.read();
  f.put(work, key, issue, 1, "2026-01-02T00:00:00.000Z");
  expect(
    mirrorDelta(initial.sourceInventory, (await f.read()).sourceInventory)
      .upserts,
  ).toEqual([id]);
  f.put(work, key, { ...issue, title: "edited" }, 2);
  const edited = await f.read();
  f.put(
    work,
    key,
    { ...issue, status: "closed", withoutReceipt: "obsolete" },
    3,
  );
  const closed = await f.read();
  f.db.run("DELETE FROM state_records WHERE namespace=?", [work]);
  const deleted = await f.read();
  expect(mirrorDelta(closed.sourceInventory, deleted.sourceInventory)).toEqual({
    deletions: [id],
    upserts: [],
  });
  f.put(work, key, { ...issue, title: "rebuilt" });
  const rebuilt = await f.read();
  for (const [a, b] of [
    [initial, edited],
    [edited, closed],
    [closed, initial],
    [deleted, initial],
    [initial, rebuilt],
  ] as const)
    expect(mirrorDelta(a.sourceInventory, b.sourceInventory)).toEqual({
      deletions: [],
      upserts: [id],
    });
  expect(mirrorDelta(initial.sourceInventory, initial.sourceInventory)).toEqual(
    {
      deletions: [],
      upserts: [],
    },
  );
}, 10000);

test("16000 issues stay below 192 MiB additional resident memory at return", async () => {
  using f = fixture();
  f.db.transaction(() => {
    for (let i = 1; i <= 16000; i++)
      f.put(work, "issue:work-" + i, {
        ...issue,
        id: "work-" + i,
        title: "issue " + i,
        body: "x".repeat(256) + i,
      });
  })();
  const before = process.memoryUsage.rss();
  const result = await f.read();
  expect(result.sourceInventory.size).toBe(16000);
  expect(process.memoryUsage.rss() - before).toBeLessThan(192 * 1024 * 1024);
}, 30000);

test("a WAL commit between identity and record reads appears only in the next snapshot", async () => {
  using f = fixture();
  f.db.exec("PRAGMA journal_mode=WAL");
  const commit = f.db.transaction(() => {
    f.put(work, "issue:work-1", issue);
    f.db.exec("UPDATE state_retention SET sequence=43");
  });
  const first = await f.read({
    id: approved.id,
    get projectId() {
      commit();
      return approved.projectId;
    },
  });
  expect(first.records.size).toBe(0);
  expect(first.eventHighWaterMark).toBe(42);
  const before = f.rows();
  const next = await f.read();
  expect(next.records.size).toBe(1);
  expect(next.eventHighWaterMark).toBe(43);
  expect(f.rows()).toEqual(before);
}, 10000);

test("a WAL store opens after its last connection closes", async () => {
  using f = fixture();
  f.db.exec("PRAGMA journal_mode=WAL");
  f.put(work, "issue:work-1", issue);
  expect(fs.existsSync(f.path + "-wal")).toBe(true);
  f.db.close(true);
  expect(readdirSync(f.root)).toEqual(["store.sqlite"]);
  const result = await f.read();
  expect(result.records.size).toBe(1);
}, 10000);

test.skipIf(process.platform === "win32").each(["DELETE", "WAL"])(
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
    expect((await f.read()).eventHighWaterMark).toBe(42);
    expect(rival()).toBe("SQLITE_BUSY");
    f.db.exec("COMMIT");
    expect(rival()).toBe("written");
    expect((await f.read()).eventHighWaterMark).toBe(143);
  },
  20000,
);

test("a pre-generation store retains its files and legacy content", async () => {
  using f = fixture(12);
  const closed = { ...issue, body: "password=pretend7", status: "closed" };
  f.put(work, "issue:work-1", closed);
  f.put(work, "attempt:obsolete", null);
  f.put(work, "selection:old:key", false);
  f.put(work, "link:work-1:1", {
    id: issue.id,
    relation: "source",
    url: "old/path",
  });
  f.db.close(true);
  const files = () =>
    readdirSync(f.root).map((name) => [name, readFileSync(join(f.root, name))]);
  const before = files();
  const result = await f.read();
  expect(files()).toEqual(before);
  expect(result.records.get(work + "/issue:work-1")).toEqual({
    updatedAt: at,
    value: closed,
  });
  expect(result.excluded.get(work + "/attempt")).toBe(1);
  expect(result.excluded.get(work + "/selection")).toBe(1);
  expect(result.excluded.get(work + "/link")).toBe(1);
  expect(Object.fromEntries(result.legacy)).toEqual({
    WORK_VALUE_CLOSE_EVIDENCE: 1,
  });
}, 10000);

test.each([
  ["subject", { subject: "issue:work-2" }],
  ["generation", { generation: 9 }],
])(
  "a lease whose body %s differs from its row is refused",
  async (_, body) => {
    using f = fixture();
    f.db.run("INSERT INTO state_leases VALUES(?,?,?,?)", [
      work,
      "issue:work-1",
      8,
      JSON.stringify({
        subject: "issue:work-1",
        expiresAt: "2027-01-01T00:00:00.000Z",
        generation: 8,
        holder: { actor, session: { id: "private" } },
        ...body,
      }),
    ]);
    await expect(f.read()).rejects.toThrow(
      "Invalid mirror family forge/work/lease",
    );
  },
  10000,
);

test("a migration ID from the store stays out of the refusal", async () => {
  using f = fixture();
  f.db.run("INSERT INTO state_migrations VALUES(?)", ["999_private_marker"]);
  const error = await pathFreeFailure(f.root, () => f.read());
  expect(error.message).toBe(
    "Mirror source store was written by a newer Forge",
  );
  expect(
    [
      error.stack,
      errorText(error),
      inspect(error, { depth: Infinity, showHidden: true }),
    ].join(),
  ).not.toContain("private_marker");
}, 10000);

test("a store replaced during the read is refused", async () => {
  using f = fixture();
  using other = fixture();
  await expect(
    f.read({
      id: approved.id,
      get projectId() {
        if (fs.existsSync(other.path)) fs.renameSync(other.path, f.path);
        return approved.projectId;
      },
    }),
  ).rejects.toBeInstanceOf(StoreRestoringError);
}, 10000);

test("a missing retention migration is identified", async () => {
  using f = fixture(5);
  await expect(f.read()).rejects.toThrow("006_state_retention");
}, 10000);

test("legacy close evidence cannot mask a malformed issue", async () => {
  using f = fixture();
  f.put(work, "issue:work-1", { ...issue, status: "closed", title: 42 });
  await expect(f.read()).rejects.toThrow(
    "Invalid mirror family forge/work/issue",
  );
}, 10000);

test.each(["counter", "lock"])(
  "copy refuses a concurrent %s change",
  async (kind) => {
    using f = fixture();
    const instant = new Date(at);
    fs.utimesSync(f.path, instant, instant);
    const before = fs.statSync(f.path, { bigint: true });
    let changed = false;
    await expect(
      readStoreCopy(
        f.path,
        () => true,
        (...command) => {
          const copied = probeExecutable(...command);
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

test.each([
  ["replaced", "before the baseline stamp", 1],
  ["replaced", "after the baseline stamp", 2],
  ["deleted", "after the baseline stamp", 2],
])(
  "a store %s %s is refused",
  async (change, _, at) => {
    using f = fixture();
    using other = fixture();
    let calls = 0;
    await expect(
      readStoreCopy(
        f.path,
        () => true,
        (...command) => {
          if (++calls === at) {
            if (change === "deleted") fs.unlinkSync(f.path);
            else fs.renameSync(other.path, f.path);
          }
          return probeExecutable(...command);
        },
      ),
    ).rejects.toBeInstanceOf(StoreRestoringError);
    expect(calls).toBeGreaterThanOrEqual(at);
  },
  10000,
);

function errorText(value: unknown, seen = new Set<unknown>()): string {
  if (typeof value !== "object" || value === null) return String(value);
  if (seen.has(value)) return "";
  seen.add(value);
  return Reflect.ownKeys(value)
    .map((key) => String(key) + errorText(Reflect.get(value, key), seen))
    .join("\n");
}

async function pathFreeFailure(root: string, read: () => Promise<unknown>) {
  const error = await read().then(
    () => undefined,
    (failure: unknown) => failure,
  );
  if (!(error instanceof Error)) throw new Error("Expected an Error rejection");
  for (const text of [
    error.message,
    error.stack ?? "",
    errorText(error),
    inspect(error, { depth: Infinity, showHidden: true }),
  ]) {
    expect(text).not.toContain(basename(root));
    expect(text).not.toContain(".forge-inspect-");
  }
  return error;
}

function useTemp(path: string) {
  const names = ["TMPDIR", "TEMP", "TMP"];
  const before = names.map((name) => process.env[name]);
  for (const name of names) process.env[name] = path;
  return {
    [Symbol.dispose]() {
      names.forEach((name, i) => {
        if (before[i] === undefined) delete process.env[name];
        else process.env[name] = before[i];
      });
    },
  };
}

const unreadable =
  "Mirror source store could not be read; check that it is a readable store file";

test("a missing store fails with its code and no path", async () => {
  using f = fixture();
  const error = await pathFreeFailure(f.root, () =>
    readMirrorSource(join(f.root, "absent.sqlite"), approved),
  );
  expect(error).toMatchObject({
    code: "ENOENT",
    message: unreadable + " (ENOENT)",
  });
}, 10000);

test("a directory in place of the store fails without its path", async () => {
  using f = fixture();
  const error = await pathFreeFailure(f.root, () =>
    readMirrorSource(f.root, approved),
  );
  expect(error.message).toBe(unreadable);
}, 10000);

test("a failure to create the temporary copy folder hides both paths", async () => {
  using f = fixture();
  using _temp = useTemp(join(f.root, "absent"));
  const error = await pathFreeFailure(f.root, () => f.read());
  expect(error).toMatchObject({ code: "ENOENT" });
}, 10000);

describe.skipIf(process.platform === "win32")("POSIX copy failures", () => {
  test("a dangling store symlink hides its path and cause", async () => {
    using f = fixture();
    const link = join(f.root, "link.sqlite");
    fs.symlinkSync(join(f.root, "absent.sqlite"), link);
    const error = await pathFreeFailure(f.root, () =>
      readMirrorSource(link, approved),
    );
    expect(error.message).toBe(unreadable);
  }, 10000);

  test("a failed sidecar copy hides the source and destination", async () => {
    using f = fixture();
    fs.writeFileSync(f.path + "-shm", "", { mode: 0o000 });
    const error = await pathFreeFailure(f.root, () => f.read());
    expect(error).toMatchObject({ code: "EACCES" });
  }, 10000);

  test.each(["success", "refusal", "restoring"])(
    "failed cleanup after a copy hides the temporary path on %s",
    async (outcome) => {
      using f = fixture();
      const folder = join(f.root, "temp");
      fs.mkdirSync(folder);
      using _temp = useTemp(folder);
      const error = await pathFreeFailure(f.root, () =>
        f.read({
          id: approved.id,
          get projectId() {
            rmSync(folder, { recursive: true, force: true });
            if (outcome === "restoring") f.put(work, "issue:work-1", issue);
            return outcome === "success" ? approved.projectId : "other";
          },
        }),
      );
      if (outcome === "success")
        expect(error).toMatchObject({ code: "ENOENT" });
      else if (outcome === "refusal")
        expect(error.message).toBe("Project identity mismatch");
      else {
        expect(error).toBeInstanceOf(StoreRestoringError);
        expect(error.message).toBe(
          "Store changed during inspection; reopen required",
        );
      }
    },
    10000,
  );
});

test("a store fenced for restore stays recognisable without its path", async () => {
  using f = fixture();
  fs.writeFileSync(f.path + ".restore-lock", "");
  const error = await pathFreeFailure(f.root, () => f.read());
  expect(error).toBeInstanceOf(StoreRestoringError);
  expect(error).toMatchObject({ code: "restoring" });
}, 10000);
