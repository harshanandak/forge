import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ResultEnvelope } from "../../src/generated/types.ts";

setDefaultTimeout(60_000);

const bin = resolve("dist/bin/forge.js");
const refuseBackup = pathToFileURL(
  resolve("test/fixtures/refuse-store-backup.mjs"),
).href;
const previous = "012_state_retired";
const newest = "013_store_generation";
const unknown = ["issue", "PLACEHOLDER_WORD"];
const add = (text: string) => [
  "memory",
  "add",
  "--input",
  JSON.stringify({ level: "device", text }),
];

function query<T>(path: string, read: (db: Database) => T): T {
  const db = new Database(path);
  try {
    return read(db);
  } finally {
    db.close();
  }
}

const ledger = (path: string) =>
  query(path, (db) =>
    db
      .query<{ id: string }, []>("SELECT id FROM state_migrations ORDER BY id")
      .all()
      .map(({ id }) => id),
  );

const counts = (path: string) =>
  query(path, (db) =>
    ["state_records", "state_events", "state_requests", "state_leases"].map(
      (table) =>
        db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()!
          .n,
    ),
  );

function fixture() {
  const work = realpathSync(
    mkdtempSync(join(tmpdir(), "forge-device-upgrade-")),
  );
  const root = join(work, "project");
  const device = join(work, "device");
  const records = join(device, "records.sqlite");
  mkdirSync(join(root, ".forge"), { recursive: true });
  writeFileSync(
    join(root, ".forge/config.yaml"),
    "blocks:\n  board: {}\n  memory: {}\n  work: {}\n",
  );
  writeFileSync(
    join(root, ".forge/project.json"),
    JSON.stringify({ schema: 1, id: randomUUID() }),
  );
  async function call(args: string[], preload?: string) {
    const child = spawn(
      "node",
      [...(preload ? ["--import", preload] : []), bin, ...args],
      {
        cwd: root,
        env: {
          ...process.env,
          FORGE_DEVICE_ROOT: device,
          FORGE_DAEMON: "0",
          FORGE_SESSION: "device-upgrade-test",
        },
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
        windowsHide: true,
      },
    );
    let stdout = "";
    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    const exit = await new Promise<number | null>((done, fail) => {
      child.on("error", fail);
      child.on("close", done);
    });
    return {
      exit,
      output: stdout + stderr,
      get result() {
        return JSON.parse(stdout) as ResultEnvelope;
      },
    };
  }
  return {
    root,
    folder: basename(work),
    records,
    call,
    async old() {
      expect((await call(add("Before the upgrade"))).exit).toBe(0);
      query(records, (db) => {
        db.run("DROP TABLE state_store_generation");
        db.run("DELETE FROM state_migrations WHERE id=?", [newest]);
      });
      expect(ledger(records).at(-1)).toBe(previous);
    },
    extras: () =>
      readdirSync(device).filter((name) => /\.(?:before|upgrade)-/.test(name)),
    path: (name: string) => join(device, name),
    [Symbol.dispose]: () => rmSync(work, { recursive: true, force: true }),
  };
}

const upgrades = (result: ResultEnvelope) =>
  result.warnings.filter(({ code }) => code === "STORE_UPGRADED");

test("a failed command leaves a device store with pending migrations untouched", async () => {
  using f = fixture();
  await f.old();
  const before = readFileSync(f.records);
  const failed = await f.call(unknown);
  expect(readFileSync(f.records).equals(before)).toBe(true);
  expect(ledger(f.records).at(-1)).toBe(previous);
  expect(f.extras()).toEqual([]);

  expect((await f.call(add("Upgrade now"))).exit).toBe(0);
  const [, events] = counts(f.records);
  const current = await f.call(unknown);
  expect(counts(f.records)[1]).toBeGreaterThan(events!);
  expect(failed.exit).toBe(current.exit);
  expect(failed.output).toBe(current.output);
  expect(failed.exit).toBe(3);
  expect(failed.result).toMatchObject({
    ok: false,
    error: { code: "UNKNOWN_COMMAND" },
  });
});

test("a write backs up the device store before upgrading it and says so once", async () => {
  using f = fixture();
  await f.old();
  const before = counts(f.records);
  const first = await f.call(add("After the upgrade"));
  expect(first.exit).toBe(0);
  expect(ledger(f.records).at(-1)).toBe(newest);
  const [backup, ...others] = f.extras();
  expect(others).toEqual([]);
  expect(backup).toStartWith(`records.sqlite.before-${newest}-`);
  expect(ledger(f.path(backup!)).at(-1)).toBe(previous);
  expect(counts(f.path(backup!))).toEqual(before);
  const [warning, ...repeated] = upgrades(first.result);
  expect(repeated).toEqual([]);
  for (const part of [previous, newest, backup!, "Older Forge builds"])
    expect(warning?.message).toContain(part);

  const second = await f.call(add("Nothing pending"));
  expect(second.exit).toBe(0);
  expect(upgrades(second.result)).toEqual([]);
  expect(f.extras()).toEqual([backup!]);
});

for (const [name, args, error] of [
  [
    "a write needing approval",
    ["memory", "forget", "--input", JSON.stringify({ id: "device/note-999" })],
    "HUMAN_REQUIRED",
  ],
  [
    "Board token create",
    [
      ..."board token create --name worker --kind agent --out".split(" "),
      "taken.txt",
    ],
    "ACCOUNT_INTEGRITY",
  ],
] as const)
  test(`${name} that upgrades the store and then fails still names the backup once`, async () => {
    using f = fixture();
    writeFileSync(join(f.root, "taken.txt"), "keep");
    await f.old();
    const failed = await f.call([...args]);
    expect(failed.result).toMatchObject({ ok: false, error: { code: error } });
    expect(ledger(f.records).at(-1)).toBe(newest);
    const [backup, ...others] = f.extras();
    expect(others).toEqual([]);
    const [warning, ...repeated] = upgrades(failed.result);
    expect(repeated).toEqual([]);
    expect(warning?.message).toContain(backup);
    expect(upgrades((await f.call([...args])).result)).toEqual([]);
  });

test("a new device store has no backup and no upgrade warning", async () => {
  using f = fixture();
  const reply = await f.call(add("First note"));
  expect(reply.exit).toBe(0);
  expect(ledger(f.records).at(-1)).toBe(newest);
  expect(upgrades(reply.result)).toEqual([]);
  expect(f.extras()).toEqual([]);
});

for (const [name, preload, reason] of [
  ["a coded error", refuseBackup, " (ENOSPC)"],
  ["an error without a code", `${refuseBackup}?uncoded`, ""],
] as const)
  test(`a backup refused by ${name} leaves the store unchanged and names no path`, async () => {
    using f = fixture();
    await f.old();
    const before = readFileSync(f.records);
    const args = add("Must not be saved");
    const json = await f.call(args, preload);
    expect(json.result).toMatchObject({
      ok: false,
      error: { code: "UNAVAILABLE" },
    });
    for (const reply of [json, await f.call([...args, "--text"], preload)]) {
      expect(reply.exit).toBe(1);
      expect(reply.output).toContain(`could not back it up${reason}. Nothing`);
      expect(reply.output).not.toContain(f.folder);
      expect(reply.output).not.toContain("no space left");
    }
    expect(readFileSync(f.records).equals(before)).toBe(true);
    expect(f.extras()).toEqual([]);
  });

test("an upgrade that fails after its backup keeps neither", async () => {
  using f = fixture();
  await f.old();
  query(f.records, (db) => db.run("UPDATE state_usage SET rows=rows+1"));
  const before = readFileSync(f.records);
  expect((await f.call(add("Must not be saved"))).exit).toBe(6);
  expect(readFileSync(f.records).equals(before)).toBe(true);
  expect(f.extras()).toEqual([]);
});

test("two processes upgrading at once make one upgrade and one backup", async () => {
  using f = fixture();
  await f.old();
  const before = counts(f.records);
  const replies = await Promise.all([
    f.call(add("First writer")),
    f.call(add("Second writer")),
  ]);
  expect(replies.map(({ exit }) => exit)).toEqual([0, 0]);
  expect(replies.flatMap(({ result }) => upgrades(result))).toHaveLength(1);
  const [backup, ...others] = f.extras();
  expect(others).toEqual([]);
  expect(ledger(f.path(backup!)).at(-1)).toBe(previous);
  expect(counts(f.path(backup!))).toEqual(before);
  expect(ledger(f.records).at(-1)).toBe(newest);
});
