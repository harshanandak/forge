import * as fs from "node:fs";
import * as commands from "../../src/assembly/serve/commands.ts";
import * as locks from "../../src/assembly/serve/backup.ts";
import { V3_IMPORT_TOTALS } from "../../cloud/src/v3-import.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";

import * as comparison from "../../tools/import-v3-compare.ts";
import { spyOn, expect, test, setDefaultTimeout, afterEach } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  readdirSync,
  mkdirSync,
  renameSync,
} from "node:fs";
import { join } from "node:path";
import { projectTemp } from "../support/project-temp.ts";
import {
  importFailure,
  importHome,
  openPinned,
} from "../../tools/import-home.ts";
import { createV3Host } from "../../cloud/src/serve-bridge.ts";
import { Registry } from "../../src/serve/registry.ts";
import { acquireServeUpLock } from "../../src/assembly/serve/backup.ts";
import * as f from "./local-import.fixture.ts";

setDefaultTimeout(60000);
const dirs: string[] = [];
afterEach(() => {
  f.cleanup();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});
function fixture(live = false) {
  const from = mkdtempSync(join(projectTemp(), "import-home-"));
  dirs.push(from);
  const home = join(from, "home");
  mkdirSync(home, { mode: 0o700 });
  const backup = join(from, "backup.sqlite");
  const db = f.database(backup);
  const owner = f.owner(db);
  owner.initialize();
  const put = (key: string, value: Parameters<typeof owner.put>[2]) =>
    owner.put(f.ns, key, value, f.actor, { expectRevision: 0 });
  put("issue:work-1", { ...f.issueValue(), prefix: "forge" });
  put("issue:work-2", {
    ...f.issueValue("work-2", "Done"),
    prefix: "forge",
    status: "closed",
    receipt: "done",
  });
  put("allocation:issue:work-", { prefix: "issue:work-", number: 2 });
  put("comment:work-1:1", { id: "work-1", body: "π\n\t'🛠️" });
  put("link:work-1:1", {
    id: "work-1",
    relation: "see-also",
    url: "https://example.org",
  });
  owner.put("forge/memory", "note/one", "private", f.actor, {
    expectRevision: 0,
  });
  owner.put("forge/memory", "note/two", "private", f.actor, {
    expectRevision: 0,
    requestId: "sent-once",
  });
  if (live) owner.acquire(f.ns, "issue:work-1", f.holder, 60000, "live");
  db.exec("PRAGMA journal_mode=DELETE");
  const records = Number(db.get("SELECT COUNT(*) AS n FROM state_records")!.n);
  const eventHighWaterMark = Number(
    db.get("SELECT MAX(sequence) AS n FROM state_events")!.n,
  );
  const meta = f.database(join(home, "serve-meta.sqlite"));
  meta.exec("PRAGMA journal_mode=WAL");
  const registry = new Registry(meta);
  registry.init();
  const path = join(home, "forge.sqlite");
  registry.register("forge", path, f.at);
  f.cleanup();
  const bytes = readFileSync(backup);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  writeFileSync(
    join(from, "source.json"),
    JSON.stringify({
      sha256,
      records,
      eventHighWaterMark,
      at: new Date(f.at).toISOString(),
    }),
  );
  const args = ["--from", from, "--data-dir", home, "--project", "forge"];
  const apply = async () => [
    ...args,
    "--apply",
    "--accept-left-behind",
    (await importHome(args)).leftBehindSha256,
  ];
  return { args, home, backup, bytes, apply, path };
}
test("preview leaves Home unchanged and acknowledged import preserves content and floor", async () => {
  const { args, home, apply, backup, bytes } = fixture();
  const before = readdirSync(home).sort();
  const preview = await importHome(args);
  expect(preview.ok).toBe(true);
  expect(JSON.stringify(preview.leftBehind)).toContain("note");
  const receipts = preview.leftBehind.records.find(
    ({ shape }) => shape === "request-receipts:*",
  );
  expect(receipts?.count).toBe(1);
  expect(readdirSync(home).sort()).toEqual(before);
  expect((await importHome([...args, "--apply"])).ok).toBe(false);
  const command = await apply();
  expect(await importHome(command)).toMatchObject({
    ok: true,
    parity: {
      ok: true,
      counts: { recordFloor: 2, records: 2, comments: 1, links: 1, closes: 1 },
    },
  });
  expect(await importHome(command)).toMatchObject({
    ok: false,
    reason: "Project is not empty",
  });
  expect(readFileSync(backup)).toEqual(bytes);
});
test("live claims refuse even with acknowledgement", async () => {
  const { apply } = fixture(true);
  expect(await importHome(await apply())).toMatchObject({
    ok: false,
    leftBehind: { liveLeases: 1 },
  });
});
test("rollback before commit permits retry", async () => {
  const command = await fixture().apply();
  const report = comparison.parityReport;
  const spy = spyOn(comparison, "parityReport")
    .mockImplementationOnce(report)
    .mockImplementationOnce(() => {
      throw Error("interrupted");
    });
  try {
    await expect(importHome(command)).rejects.toThrow("interrupted");
  } finally {
    spy.mockRestore();
  }
  expect((await importHome(command)).ok).toBe(true);
});
test("running Home refuses import", async () => {
  const { home, apply } = fixture();
  const command = await apply();
  const lock = await acquireServeUpLock(home);
  try {
    await expect(importHome(command)).rejects.toThrow("in use");
  } finally {
    lock.release();
  }
});
test("changed export refuses before writing", async () => {
  const { backup, bytes, apply } = fixture();
  const command = await apply();
  bytes[42] = 1;
  writeFileSync(backup, bytes);
  await expect(importHome(command)).rejects.toThrow();
});

test("equal counts with different comment content roll back and identify the key", async () => {
  const { args, apply, path } = fixture();
  const command = await apply();
  const original = comparison.parityTarget;
  const spy = spyOn(comparison, "parityTarget").mockImplementation(
    (db, seal) => {
      const target = original(db, seal);
      return {
        ...target,
        read: (collection, key) =>
          key === "c1.1" ? { body: "changed" } : target.read(collection, key),
      };
    },
  );
  try {
    for (const input of [args, command]) {
      await expect(importHome(input)).rejects.toThrow("c1.1");
      expect(existsSync(path)).toBe(false);
    }
  } finally {
    spy.mockRestore();
  }
  expect((await importHome(command)).ok).toBe(true);
});
test("existing unrelated data is never overwritten", async () => {
  const { path, apply } = fixture();
  const command = await apply();
  f.database(path).exec("CREATE TABLE existing(id INTEGER)");
  f.cleanup();
  expect(await importHome(command)).toMatchObject({
    ok: false,
    reason: "Project is not empty",
  });
});
test("a missing export is reported without its folder", async () => {
  const { args, apply } = fixture();
  const command = await apply();
  rmSync(join(args[1]!, "backup.sqlite"));
  const failure = await importHome(command).then(String, importFailure);
  expect(failure).toMatchObject({ ok: false });
  expect(JSON.stringify(failure)).toContain("ENOENT");
  expect(JSON.stringify(failure)).not.toContain("import-home-");
});
test("the imported Home accepts new work and continues the numbers", async () => {
  const { home, path, apply } = fixture();
  expect((await importHome(await apply())).ok).toBe(true);
  const registry = new Registry(f.database(join(home, "serve-meta.sqlite")));
  const seal = registry.sealFor("forge");
  const db = f.database(path);
  const host = createV3Host();
  const now = Date.now();
  const token = await host.tokens.issue(
    db,
    seal,
    { device: "laptop", session: "s1", ttlMs: 3600000 },
    now,
  );
  const { tokenId, device, session, expiresAt } = token;
  const command = async (requestId: string, op: string, input: object) => {
    const reply = await host.handler({
      db,
      seal,
      now,
      project: "forge",
      route: "command",
      method: "POST",
      body: JSON.stringify({
        op,
        requestId,
        input,
        context: {
          actor: { kind: "agent", id: "agent-1" },
          session: { id: session, device },
        },
      }),
      state: false,
      search: "",
      presented: token.token,
      auth: { kind: "device", tokenId, device, session, expiresAt },
    });
    return reply.body;
  };
  try {
    expect(
      await command("one", "issue.create", { title: "Next" }),
    ).toMatchObject({ ok: true, result: { id: "forge-3" } });
    expect(
      await command("two", "issue.comment", { id: "forge-1", body: "More" }),
    ).toMatchObject({ ok: true });
  } finally {
    await host.close();
  }
});

test("a Home file replaced while it is opened is refused and closed", () => {
  const dir = mkdtempSync(join(projectTemp(), "import-home-"));
  dirs.push(dir);
  const file = join(dir, "home.sqlite");
  writeFileSync(file, "checked");
  writeFileSync(join(dir, "other.sqlite"), "other");
  let closed = 0;
  const handle = { close: () => void closed++ };
  expect(openPinned(file, () => handle)).toBe(handle);
  expect(() =>
    openPinned(file, () => {
      renameSync(join(dir, "other.sqlite"), file);
      return handle;
    }),
  ).toThrow("replaced while it was opened");
  expect(closed).toBe(1);
});

test("an unexpected failure is reported without its text", () => {
  const reason = importFailure(Error("ACL failed for /private/folder")).reason;
  expect(reason).toBe("Import failed");
});

test("known failures use fixed messages and unknown codes stay private", () => {
  expect(
    importFailure(
      new ForgeFailure({
        code: "INPUT_INVALID",
        message: "private",
        retry: "never",
      }),
    ).reason,
  ).toBe("INPUT_INVALID: Invalid import input");
  expect(importFailure({ code: "/private" }).reason).toBe("Import failed");
});

test("preview and apply enforce the same transcript limit", async () => {
  const { args, apply, path } = fixture();
  const command = await apply();
  const limits = V3_IMPORT_TOTALS[0];
  const previous = limits[1];
  try {
    Reflect.set(limits, 1, 0);
    for (const input of [args, command])
      expect(await importHome(input).catch(importFailure)).toMatchObject({
        ok: false,
        reason: "STORAGE_LIMIT_EXCEEDED: Import exceeds Home capacity",
      });
    expect(readdirSync(join(path, ".."))).not.toContain("forge.sqlite");
  } finally {
    Reflect.set(limits, 1, previous);
  }
});

test("refused import leaves empty metadata untouched", async () => {
  const { home, apply } = fixture();
  const command = await apply();
  const file = join(home, "serve-meta.sqlite");
  writeFileSync(file, "");
  expect((await importHome(command)).ok).toBe(false);
  expect(readFileSync(file).length).toBe(0);
});

test("cleanup failure preserves committed success", async () => {
  const command = await fixture().apply();
  const acquire = locks.acquireServeExclusiveLock;
  const spy = spyOn(locks, "acquireServeExclusiveLock").mockImplementationOnce(
    async (dir) => {
      const lock = await acquire(dir);
      return {
        ...lock,
        release() {
          lock.release();
          throw Error("private");
        },
      };
    },
  );
  try {
    expect(await importHome(command)).toMatchObject({
      ok: true,
      warning: "Import committed but cleanup failed",
    });
  } finally {
    spy.mockRestore();
  }
});

test("both modes refuse a rollback journal even for a missing project", async () => {
  const { path, args, apply } = fixture();
  const command = await apply();
  writeFileSync(path + "-journal", "pending");
  for (const input of [args, command])
    expect(await importHome(input).catch(importFailure)).toMatchObject({
      ok: false,
      reason: "The Home is running or was not stopped cleanly",
    });
});

test.skipIf(process.platform !== "win32")(
  "Windows accepts another casing of the Home folder",
  async () => {
    const { args, home } = fixture();
    args[3] = home.toUpperCase();
    expect((await importHome(args)).ok).toBe(true);
  },
);

test("both modes refuse a project view", async () => {
  const { args, apply, path } = fixture();
  const command = await apply();
  f.database(path).exec("CREATE VIEW cloud_v3_pages AS SELECT 1");
  f.cleanup();
  for (const input of [args, command])
    expect(await importHome(input)).toMatchObject({
      ok: false,
      reason: "Project is not empty",
    });
});

test("invalid options never echo private values", async () => {
  for (const option of ["--private", "--apply=private", "--from"])
    expect(await importHome([option]).catch(importFailure)).toEqual({
      ok: false,
      reason: "Invalid options",
    });
});

for (const metadata of [true, false])
  for (const committed of [false, true])
    test(`${metadata ? "metadata" : "project"} close failure ${committed ? "after" : "before"} commit`, async () => {
      const { apply, path } = fixture();
      const command = await apply();
      const wrap = commands.wrapBinding;
      const spy = spyOn(commands, "wrapBinding").mockImplementation(
        (binding) => {
          const db = wrap(binding);
          const isMeta = Boolean(
            db.get("SELECT 1 FROM sqlite_schema WHERE name='serve_projects'"),
          );
          const onDisk = Boolean(db.get("PRAGMA database_list")?.file);
          if (isMeta === metadata && onDisk === committed) {
            const close = db.close.bind(db);
            db.close = () => {
              close();
              throw Error("private close failure");
            };
          }
          return db;
        },
      );
      try {
        if (committed)
          expect(await importHome(command)).toMatchObject({
            ok: true,
            warning: "Import committed but cleanup failed",
          });
        else
          await expect(importHome(command)).rejects.toThrow(
            "private close failure",
          );
        expect(existsSync(path)).toBe(committed);
      } finally {
        spy.mockRestore();
      }
    });

test("only the empty serve table and its automatic index are allowed", async () => {
  const { path, args, apply } = fixture();
  const command = await apply();
  const change = (sql: string) => {
    f.database(path).exec(sql);
    f.cleanup();
  };
  change(
    "CREATE TABLE forge_serve_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  );
  expect((await importHome(args)).ok).toBe(true);
  for (const sql of [
    "ALTER TABLE forge_serve_kv ADD COLUMN extra TEXT",
    "ALTER TABLE forge_serve_kv DROP COLUMN extra; CREATE INDEX extra ON forge_serve_kv(value)",
    "DROP INDEX extra; CREATE TRIGGER extra AFTER INSERT ON forge_serve_kv BEGIN SELECT 1; END",
  ]) {
    change(sql);
    for (const input of [args, command])
      expect(await importHome(input)).toMatchObject({
        ok: false,
        reason: "Project is not empty",
      });
  }
});

test("a different registered folder leaves both project files unchanged", async () => {
  const { home, path, args, apply } = fixture();
  const command = await apply();
  const other = join(home, "..", "other");
  mkdirSync(other);
  const otherFile = join(other, "forge.sqlite");
  writeFileSync(path, "");
  writeFileSync(otherFile, "untouched");
  const registered = join(home, "..", "Home");
  const meta = f.database(join(home, "serve-meta.sqlite"));
  meta.run("UPDATE serve_projects SET path=?", [
    join(registered, "forge.sqlite"),
  ]);
  f.cleanup();
  const original = fs.lstatSync;
  const stat = spyOn(fs, "lstatSync").mockImplementation(
    new Proxy(original, {
      apply(target, receiver, params) {
        if (params[0] === registered) params[0] = other;
        return Reflect.apply(target, receiver, params) as ReturnType<
          typeof original
        >;
      },
    }),
  );
  try {
    for (const input of [args, command])
      expect(await importHome(input)).toMatchObject({
        ok: false,
        reason: "Project not registered",
      });
    expect(readFileSync(path).length).toBe(0);
    expect(readFileSync(otherFile, "utf8")).toBe("untouched");
  } finally {
    stat.mockRestore();
  }
});

test("preview refuses an unfinished restore without taking the lock", async () => {
  const { home, args } = fixture();
  mkdirSync(join(home, ".serve-restore-pending"));
  const before = readdirSync(home);
  expect(await importHome(args).catch(importFailure)).toMatchObject({
    ok: false,
    reason: "INPUT_CONFLICT: Home is in use or conflicts with this import",
  });
  expect(readdirSync(home)).toEqual(before);
});

test("zero-byte WAL and rollback journals allow import", async () => {
  const { path, apply } = fixture();
  for (const suffix of ["-wal", "-journal"]) writeFileSync(path + suffix, "");
  expect((await importHome(await apply())).ok).toBe(true);
});
