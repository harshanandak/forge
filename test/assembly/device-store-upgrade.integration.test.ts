import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import type { ResultEnvelope } from "../../src/generated/types.ts";

setDefaultTimeout(60_000);

const bin = resolve("dist/bin/forge.js");
const refuseBackup = pathToFileURL(
  resolve("test/fixtures/refuse-store-backup.mjs"),
).href;
const requestBeforeStartup = pathToFileURL(
  resolve("test/fixtures/board-request-before-startup.mjs"),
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

function downgrade(path: string) {
  query(path, (db) => {
    db.run("DROP TABLE state_store_generation");
    db.run("DELETE FROM state_migrations WHERE id=?", [newest]);
  });
  expect(ledger(path).at(-1)).toBe(previous);
}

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
  const token = randomUUID();
  const start = (args: string[], preload?: string) =>
    spawn("node", [...(preload ? ["--import", preload] : []), bin, ...args], {
      cwd: root,
      env: {
        ...process.env,
        FORGE_DEVICE_ROOT: device,
        FORGE_DAEMON: "0",
        FORGE_SESSION: "device-upgrade-test",
        FORGE_BOARD_TOKEN: token,
      },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
      windowsHide: true,
    });
  async function serve(
    run: (
      post: (path: string) => Promise<string>,
      server: ReturnType<typeof start>,
    ) => Promise<void>,
    args: string[] = [],
    preload?: string,
  ) {
    const server = start(["board", "serve", ...args], preload);
    const closed = once(server, "close");
    let stderr = "";
    server.stderr.on("data", (chunk) => (stderr += String(chunk)));
    const lines = createInterface(server.stdout);
    try {
      const line = await Promise.race([
        once(lines, "line").then(([first]) => String(first)),
        closed.then(() => {
          throw new Error(`Board did not start: ${stderr}`);
        }),
      ]);
      const result = JSON.parse(line) as ResultEnvelope & {
        result?: { origin: string };
      };
      if (!result.result) throw new Error(`Board did not start: ${line}`);
      const { origin } = result.result;
      await run(async (path) => {
        const response = await fetch(`${origin}/channels`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            ...(preload ? { host: "board.example.test" } : {}),
          },
          body: JSON.stringify({ path }),
        });
        const body = await response.text();
        expect(response.status, body).toBe(201);
        return JSON.stringify([...response.headers]) + body;
      }, server);
      server.kill();
      await closed;
      return { result, stderr };
    } finally {
      lines.close();
      server.kill();
      await closed;
    }
  }
  async function call(args: string[], preload?: string) {
    const child = start(args, preload);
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
    work,
    device,
    token,
    folder: basename(work),
    records,
    call,
    serve,
    async old() {
      expect((await call(add("Before the upgrade"))).exit).toBe(0);
      downgrade(records);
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
    process.platform === "darwin" ? "UNAVAILABLE" : "ACCOUNT_INTEGRITY",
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

test("an upgrade during a Board request is told once, on the server's stderr only", async () => {
  using f = fixture();
  await f.old();
  const replies: string[] = [];
  const { result, stderr } = await f.serve(async (post) => {
    expect(ledger(f.records).at(-1)).toBe(previous);
    replies.push(await post("first"));
    expect(ledger(f.records).at(-1)).toBe(newest);
    replies.push(await post("second"));
  });
  const [backup, ...others] = f.extras();
  expect(others).toEqual([]);
  expect(upgrades(result)).toEqual([]);
  expect(stderr.split(backup!)).toHaveLength(2);
  expect(stderr.split("Forge upgraded the device store")).toHaveLength(2);
  expect(stderr).not.toContain(f.folder);
  expect(stderr).not.toContain(f.token);
  for (const reply of replies) {
    expect(reply).not.toContain(".before-");
    expect(reply).not.toContain("upgraded");
  }
});

test("a project store upgrade during a Board request is told once, on the server's stderr", async () => {
  using f = fixture();
  const store = join(f.root, ".forge/state.sqlite");
  await f.serve(async (post) => void (await post("first")));
  downgrade(store);
  const { result, stderr } = await f.serve(async (post) => {
    expect(ledger(store).at(-1)).toBe(previous);
    await post("second");
    expect(ledger(store).at(-1)).toBe(newest);
  });
  const [backup, ...others] = readdirSync(
    join(f.root, ".forge/state-backups"),
  ).filter((name) => name !== ".gitignore");
  expect(others).toEqual([]);
  expect(upgrades(result)).toEqual([]);
  expect(stderr.split(`.forge/state-backups/${backup}`)).toHaveLength(2);
  expect(stderr).not.toContain(f.folder);
});

test("an upgrade before Board answers its startup is told once, in that answer", async () => {
  using f = fixture();
  await f.old();
  const { result, stderr } = await f.serve(
    async (post) => {
      expect(ledger(f.records).at(-1)).toBe(newest);
      await post("second");
    },
    [
      "--public-url",
      "http://board.example.test",
      "--allow-host",
      '["board.example.test"]',
    ],
    requestBeforeStartup,
  );
  const [backup, ...others] = f.extras();
  expect(others).toEqual([]);
  const [warning, ...repeated] = upgrades(result);
  expect(repeated).toEqual([]);
  expect(warning?.message).toContain(backup);
  expect(stderr).not.toContain(backup);
});

test("a Board server whose stderr is closed keeps serving after an upgrade", async () => {
  using f = fixture();
  await f.old();
  await f.serve(async (post, server) => {
    server.stderr.destroy();
    await post("first");
    expect(ledger(f.records).at(-1)).toBe(newest);
    await post("second");
  });
});

test("the README rollback steps restore the backup despite a leftover journal", async () => {
  using f = fixture();
  await f.old();
  const before = counts(f.records);
  expect((await f.call(add("After the upgrade"))).exit).toBe(0);
  const [backup] = f.extras();
  const image = readFileSync(f.path(backup!));
  const journal = `${f.records}-journal`;
  const probe = join(f.work, "probe.sqlite");
  const interrupted = join(f.work, "interrupted.sqlite");
  let settled = 0;

  query(f.records, (db) => {
    db.run("PRAGMA journal_mode=DELETE");
    settled = readFileSync(f.records).length;
    db.run("PRAGMA cache_size=1");
    db.run("BEGIN IMMEDIATE");
    db.run("CREATE TABLE interrupted (value BLOB)");
    db.run(
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<200) INSERT INTO interrupted SELECT randomblob(4096) FROM n",
    );
    for (const copy of [probe, interrupted]) {
      copyFileSync(f.records, copy);
      copyFileSync(journal, `${copy}-journal`);
    }
    db.run("ROLLBACK");
  });
  copyFileSync(interrupted, f.records);
  copyFileSync(`${interrupted}-journal`, journal);

  const appleKeepsPagesInMemory = process.platform === "darwin";
  if (!appleKeepsPagesInMemory)
    expect(readFileSync(probe).length).toBeGreaterThan(settled);
  expect(ledger(probe).at(-1)).toBe(newest);
  const probeJournal = `${probe}-journal`;
  if (existsSync(probeJournal)) {
    const header = readFileSync(probeJournal).subarray(0, 8);
    expect(header.equals(Buffer.alloc(header.length))).toBe(true);
  }
  expect(
    query(probe, (db) =>
      db.query("SELECT name FROM sqlite_schema WHERE name='interrupted'").all(),
    ),
  ).toEqual([]);
  expect(readFileSync(probe).length).toBe(settled);

  const aside = join(f.work, "aside");
  mkdirSync(aside);
  const moved = readdirSync(f.device).filter((name) =>
    /^records\.sqlite(?:-journal|-wal|-shm)?$/.test(name),
  );
  expect(moved.sort()).toEqual(["records.sqlite", "records.sqlite-journal"]);
  for (const name of moved) renameSync(f.path(name), join(aside, name));
  copyFileSync(f.path(backup!), f.records);

  expect(
    query(f.records, (db) => db.query("PRAGMA integrity_check").all()),
  ).toEqual([{ integrity_check: "ok" }]);
  expect(readFileSync(f.records).equals(image)).toBe(true);
  expect(ledger(f.records).at(-1)).toBe(previous);
  expect(counts(f.records)).toEqual(before);
  expect(f.extras()).toEqual([backup!]);
  expect((await f.call(add("After the rollback"))).exit).toBe(0);
});
