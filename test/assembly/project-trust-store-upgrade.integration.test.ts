import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ResultEnvelope } from "../../src/generated/types.ts";

setDefaultTimeout(60_000);

const bin = resolve("dist/bin/forge.js");
const preload = (name: string) =>
  pathToFileURL(resolve("test/fixtures", name)).href;
const previous = "012_state_retired";
const newest = "013_store_generation";
const kinds = ["project", "trust"] as const;

function query<T>(path: string, read: (db: Database) => T): T {
  const db = new Database(path);
  try {
    return read(db);
  } finally {
    db.close();
  }
}

const lastMigration = (path: string) =>
  query(
    path,
    (db) =>
      db
        .query<{ id: string }, []>("SELECT max(id) AS id FROM state_migrations")
        .get()!.id,
  );

const counts = (path: string) =>
  query(path, (db) =>
    ["state_records", "state_events", "state_requests", "state_leases"].map(
      (table) =>
        db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()!
          .n,
    ),
  );

function fixture(kind: (typeof kinds)[number]) {
  const work = realpathSync(
    mkdtempSync(join(tmpdir(), "forge-store-upgrade-")),
  );
  const root = join(work, "project");
  const device = join(work, "device");
  const project = kind === "project";
  const store = project
    ? join(root, ".forge/state.sqlite")
    : join(device, "trust.sqlite");
  const backups = project ? join(root, ".forge/state-backups") : device;
  mkdirSync(join(root, ".forge"), { recursive: true });
  writeFileSync(join(root, ".forge/config.yaml"), "blocks:\n  work: {}\n");
  writeFileSync(
    join(root, ".forge/project.json"),
    JSON.stringify({ schema: 1, id: randomUUID() }),
  );
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
    });
  git("init", "--quiet");
  const writeArgs = project
    ? ["issue", "create", "--title", "Upgrade", "--kind", "task"]
    : ["owner", "policy", "--input", JSON.stringify({ unattended: [] })];
  const write = (hook?: string) => run(writeArgs, hook);
  async function run(args: string[], hook?: string) {
    const child = spawn(
      "node",
      [...(hook ? ["--import", preload(hook)] : []), bin, ...args],
      {
        cwd: root,
        env: {
          ...process.env,
          FORGE_DEVICE_ROOT: device,
          FORGE_DAEMON: "0",
          FORGE_SESSION: "store-upgrade-test",
        },
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
        windowsHide: true,
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    await new Promise((done, fail) => {
      child.on("error", fail);
      child.on("close", done);
    });
    const result = JSON.parse(stdout) as ResultEnvelope;
    return {
      result: result.ok ? result.result : undefined,
      output: stdout + stderr,
      code: result.ok ? "OK" : result.error.code,
      upgrades: result.warnings.filter(({ code }) => code === "STORE_UPGRADED"),
    };
  }
  return {
    root,
    work,
    store,
    backups,
    folder: basename(work),
    success: project ? "OK" : "APPROVAL_REQUIRED",
    shown: project ? ".forge/state-backups/" : "",
    git,
    write,
    run,
    async old() {
      const created = await write();
      expect(created.code).toBe(this.success);
      query(store, (db) => {
        db.run("DROP TABLE state_store_generation");
        db.run("DELETE FROM state_migrations WHERE id=?", [newest]);
      });
      expect(lastMigration(store)).toBe(previous);
      return created.result;
    },
    extras: () =>
      existsSync(backups)
        ? readdirSync(backups).filter((name) =>
            /\.(?:before|upgrade|ignore)-/.test(name),
          )
        : [],
    [Symbol.dispose]: () => rmSync(work, { recursive: true, force: true }),
  };
}

test("issue orient reads a project before the store generation migration without upgrading it", async () => {
  using f = fixture("project");
  const { id } = (await f.old()) as { id: string };
  const orient = await f.run(["issue", "orient", id]);
  expect(orient.code).toBe("OK");
  expect(orient.result).toMatchObject({ id });
  expect(orient.result).not.toHaveProperty("inconsistent");
  expect(lastMigration(f.store)).toBe(previous);
}, 60_000);

for (const kind of kinds) {
  test(`a write backs up the ${kind} store before upgrading it and says so once`, async () => {
    using f = fixture(kind);
    const fresh = await f.write();
    expect(fresh.code).toBe(f.success);
    expect(fresh.upgrades).toEqual([]);
    expect(f.extras()).toEqual([]);

    await f.old();
    const before = counts(f.store);
    const first = await f.write();
    expect(first.code).toBe(f.success);
    expect(lastMigration(f.store)).toBe(newest);
    const [backup, ...others] = f.extras();
    expect(others).toEqual([]);
    expect(backup).toStartWith(`${basename(f.store)}.before-${newest}-`);
    expect(lastMigration(join(f.backups, backup!))).toBe(previous);
    expect(counts(join(f.backups, backup!))).toEqual(before);
    const [warning, ...repeated] = first.upgrades;
    expect(repeated).toEqual([]);
    for (const part of [`the ${kind} store`, previous, ` ${f.shown}${backup}.`])
      expect(warning?.message).toContain(part);
    expect(warning?.message).not.toContain(f.folder);

    const second = await f.write();
    expect(second.code).toBe(f.success);
    expect(second.upgrades).toEqual([]);
    expect(f.extras()).toEqual([backup!]);
  });

  test(`a refused backup leaves the ${kind} store unchanged and names no path`, async () => {
    using f = fixture(kind);
    await f.old();
    const before = readFileSync(f.store);
    const reply = await f.write("refuse-store-backup.mjs");
    expect(reply.code).toBe("UNAVAILABLE");
    expect(reply.output).toContain(
      `upgrade the ${kind} store, but Forge could not back it up (ENOSPC). Nothing`,
    );
    expect(reply.output).not.toContain(f.folder);
    expect(readFileSync(f.store).equals(before)).toBe(true);
    expect(f.extras()).toEqual([]);
  });

  test(`an upgrade of the ${kind} store that fails after its backup keeps neither`, async () => {
    using f = fixture(kind);
    await f.old();
    query(f.store, (db) => db.run("UPDATE state_usage SET rows=rows+1"));
    const before = readFileSync(f.store);
    expect((await f.write()).code).not.toBe(f.success);
    expect(readFileSync(f.store).equals(before)).toBe(true);
    expect(f.extras()).toEqual([]);
  });

  test(`two processes upgrading the ${kind} store at once make one upgrade and one backup`, async () => {
    using f = fixture(kind);
    await f.old();
    const before = counts(f.store);
    const replies = await Promise.all([f.write(), f.write()]);
    expect(replies.map(({ code }) => code)).toEqual([f.success, f.success]);
    expect(replies.flatMap(({ upgrades }) => upgrades)).toHaveLength(1);
    const [backup, ...others] = f.extras();
    expect(others).toEqual([]);
    expect(counts(join(f.backups, backup!))).toEqual(before);
    expect(lastMigration(f.store)).toBe(newest);
  });

  test(`the README rollback steps restore the ${kind} store from its backup`, async () => {
    using f = fixture(kind);
    await f.old();
    const before = counts(f.store);
    await f.write();
    const [backup] = f.extras();
    const aside = join(f.work, "aside");
    mkdirSync(aside);
    for (const suffix of ["", "-journal", "-wal", "-shm"])
      if (existsSync(f.store + suffix))
        renameSync(f.store + suffix, join(aside, `store${suffix}`));
    copyFileSync(join(f.backups, backup!), f.store);
    expect(lastMigration(f.store)).toBe(previous);
    expect(counts(f.store)).toEqual(before);
    expect((await f.write()).code).toBe(f.success);
    expect(f.extras()).toHaveLength(2);
  });
}

test("Git never lists a project backup in a repository without ignore rules", async () => {
  using f = fixture("project");
  await f.old();
  const reply = await f.write("report-backup-staging.mjs");
  expect(reply.code).toBe("OK");
  expect(reply.output).toContain('staging after "*\\n"');
  expect(f.extras()).toHaveLength(1);
  expect(readdirSync(f.backups)).toContain(".gitignore");
  for (const listed of [
    f.git("status", "--porcelain", "--untracked-files=all"),
    f.git("add", "-A", "--dry-run"),
  ]) {
    expect(listed).toContain(".forge/config.yaml");
    expect(listed).not.toContain("state-backups");
  }
});

test("an existing project backup folder without an ignore file gets one", async () => {
  using f = fixture("project");
  await f.old();
  mkdirSync(f.backups);
  expect((await f.write()).upgrades).toHaveLength(1);
  expect(readFileSync(join(f.backups, ".gitignore"), "utf8")).toBe("*\n");
});

const unsafe: [string, (backups: string, elsewhere: string) => void][] = [
  ["a link", (path, to) => symlinkSync(to, path, "junction")],
  ["a file", (path) => writeFileSync(path, "keep")],
  [
    "a folder whose ignore file lacks *",
    (path) => {
      mkdirSync(path);
      writeFileSync(join(path, ".gitignore"), "*.log\n");
    },
  ],
  [
    "a folder whose ignore file lets files back in",
    (path) => {
      mkdirSync(path);
      writeFileSync(join(path, ".gitignore"), "*\n!state.sqlite.*\n");
    },
  ],
  [
    "a folder whose ignore file is a folder",
    (path) => mkdirSync(join(path, ".gitignore"), { recursive: true }),
  ],
];
for (const [name, place] of unsafe)
  test(`${name} at the project backup path refuses the upgrade and is left alone`, async () => {
    using f = fixture("project");
    await f.old();
    const elsewhere = join(f.work, "elsewhere");
    mkdirSync(elsewhere);
    place(f.backups, elsewhere);
    const ignore = join(f.backups, ".gitignore");
    const read = () => {
      try {
        return readFileSync(ignore, "utf8");
      } catch {
        return undefined;
      }
    };
    const rules = read();
    const before = readFileSync(f.store);
    const reply = await f.write();
    expect(reply.code).toBe("UNAVAILABLE");
    expect(reply.output).toContain("make sure .forge/state-backups is a plain");
    expect(reply.output).not.toContain(f.folder);
    expect(readFileSync(f.store).equals(before)).toBe(true);
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(read()).toBe(rules);
  });
