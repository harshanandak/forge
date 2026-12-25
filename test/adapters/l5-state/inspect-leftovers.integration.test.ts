import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import * as nodeFs from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  createSqliteStore,
  readStoreCopy,
} from "../../../src/adapters/store-sqlite/index.ts";
import { runRawCopy } from "../../../src/assembly/store-copy.ts";

const HOUR_MS = 60 * 60 * 1000;
const childFixture = join(import.meta.dirname, "inspect-leftovers.fixture.ts");

function useTemp(path: string) {
  const names = ["TMPDIR", "TEMP", "TMP"];
  const before = names.map((name) => process.env[name]);
  for (const name of names) process.env[name] = path;
  return {
    [Symbol.dispose]() {
      names.forEach((name, index) => {
        if (before[index] === undefined) delete process.env[name];
        else process.env[name] = before[index];
      });
    },
  };
}

function storeFixture(mode: "DELETE" | "WAL") {
  const root = nodeFs.realpathSync.native(
    nodeFs.mkdtempSync(join(tmpdir(), "forge-inspect-leftovers-")),
  );
  const temp = join(root, "tmp");
  const storeDir = join(root, "store");
  nodeFs.mkdirSync(temp, { mode: 0o700 });
  nodeFs.mkdirSync(storeDir);
  const path = join(storeDir, "state.sqlite");
  const seed = mode === "WAL" ? join(root, "seed.sqlite") : path;
  const db = new Database(seed);
  try {
    db.exec(
      "PRAGMA journal_mode=DELETE; CREATE TABLE state_retention(sequence INTEGER NOT NULL); INSERT INTO state_retention VALUES(42);",
    );
    if (mode === "WAL") {
      db.exec(
        "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE state_retention SET sequence=43;",
      );
      nodeFs.copyFileSync(seed, path);
      nodeFs.copyFileSync(`${seed}-wal`, `${path}-wal`);
    }
  } finally {
    db.close(true);
  }
  return {
    root,
    temp,
    storeDir,
    path,
    [Symbol.dispose]() {
      nodeFs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function ageTree(folder: string, ageMs: number): void {
  const when = new Date(Date.now() - ageMs);
  for (const name of nodeFs.readdirSync(folder)) {
    const entry = join(folder, name);
    if (!nodeFs.lstatSync(entry).isSymbolicLink())
      nodeFs.utimesSync(entry, when, when);
  }
  nodeFs.utimesSync(folder, when, when);
}

function makeLeftover(
  temp: string,
  name: string,
  files: readonly string[],
  ageMs: number,
  chmodZero = false,
): string {
  const folder = join(temp, name);
  nodeFs.mkdirSync(folder, { mode: 0o700 });
  for (const file of files) {
    const target = join(folder, file);
    nodeFs.writeFileSync(target, "not a sqlite database");
    if (chmodZero && process.platform !== "win32")
      nodeFs.chmodSync(target, 0o000);
  }
  ageTree(folder, ageMs);
  return folder;
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], {
    stdio: "ignore",
    windowsHide: true,
  });
  const pid = child.pid;
  await once(child, "exit");
  if (pid === undefined) throw new Error("child exited without a pid");
  return pid;
}

async function inspectOpen(storeDir: string, path: string): Promise<void> {
  const opened = await createSqliteStore(storeDir).open({
    path,
    readOnly: false,
    verifyExisting(db) {
      expect(db.get("SELECT sequence FROM state_retention")).toBeDefined();
    },
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  await opened.handle.close();
}

const readCopySequence = (path: string) =>
  readStoreCopy(
    path,
    (db) => Number(db.get("SELECT sequence FROM state_retention")?.sequence),
    runRawCopy,
  );

test("next inspection removes an aged leftover from a killed copy process", async () => {
  using f = storeFixture("WAL");
  using _temp = useTemp(f.temp);
  const child = spawn(process.execPath, [childFixture, f.storeDir, f.path], {
    env: { ...process.env, TMPDIR: f.temp, TEMP: f.temp, TMP: f.temp },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const exited = once(child, "exit");
  let leftover: string;
  try {
    leftover = (
      await Promise.race([
        once(createInterface({ input: child.stdout }), "line").then((values) =>
          String(values[0] ?? ""),
        ),
        exited.then(() => {
          throw new Error(`copy child exited early: ${stderr}`);
        }),
      ])
    ).trim();
    child.kill("SIGKILL");
    await exited;
  } finally {
    child.kill("SIGKILL");
  }
  expect(child.pid).toBeDefined();
  expect(nodeFs.existsSync(leftover)).toBe(true);
  expect(nodeFs.existsSync(join(leftover, "state.sqlite"))).toBe(true);
  expect(basename(leftover)).toMatch(
    new RegExp(
      `^\\.forge-inspect-${child.pid}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`,
    ),
  );
  ageTree(leftover, 2 * HOUR_MS);
  await inspectOpen(f.storeDir, f.path);
  expect(nodeFs.existsSync(leftover)).toBe(false);
}, 30_000);

test("cleanup keeps live, young, linked, unexpected, non-matching, and recent legacy folders", async () => {
  using f = storeFixture("WAL");
  using _temp = useTemp(f.temp);
  const dead = await deadPid();
  const removable = makeLeftover(
    f.temp,
    `.forge-inspect-${dead}-${randomUUID()}`,
    [
      "state.sqlite",
      "state.sqlite-journal",
      "state.sqlite-wal",
      "state.sqlite-shm",
    ],
    2 * HOUR_MS,
    true,
  );
  const live = makeLeftover(
    f.temp,
    `.forge-inspect-${process.pid}-${randomUUID()}`,
    ["state.sqlite"],
    2 * HOUR_MS,
  );
  const young = makeLeftover(
    f.temp,
    `.forge-inspect-${dead}-${randomUUID()}`,
    ["state.sqlite"],
    30 * 60 * 1000,
  );
  const freshChild = makeLeftover(
    f.temp,
    `.forge-inspect-${dead}-${randomUUID()}`,
    ["state.sqlite", "state.sqlite-wal"],
    2 * HOUR_MS,
  );
  const freshNow = new Date(Date.now() - 10 * 60 * 1000);
  nodeFs.utimesSync(join(freshChild, "state.sqlite-wal"), freshNow, freshNow);
  const linkTarget = makeLeftover(
    f.root,
    "link-target",
    ["state.sqlite"],
    48 * HOUR_MS,
  );
  const matchingLink = join(f.temp, `.forge-inspect-${dead}-${randomUUID()}`);
  nodeFs.symlinkSync(
    linkTarget,
    matchingLink,
    process.platform === "win32" ? "junction" : "dir",
  );
  const innerTarget = join(f.root, "inner-target");
  if (process.platform === "win32") nodeFs.mkdirSync(innerTarget);
  else nodeFs.writeFileSync(innerTarget, "keep");
  const withInnerLink = join(f.temp, `.forge-inspect-${dead}-${randomUUID()}`);
  nodeFs.mkdirSync(withInnerLink);
  nodeFs.symlinkSync(
    innerTarget,
    join(withInnerLink, "state.sqlite"),
    process.platform === "win32" ? "junction" : "file",
  );
  ageTree(withInnerLink, 48 * HOUR_MS);
  const unexpected = makeLeftover(
    f.temp,
    `.forge-inspect-${dead}-${randomUUID()}`,
    ["state.sqlite", "notes.txt"],
    48 * HOUR_MS,
  );
  const nonMatching = [
    `.forge-inspect-0-${randomUUID()}`,
    `.forge-inspect-${dead}-${randomUUID()}-extra`,
    ".forge-inspect-not-a-uuid",
    `.serve-backup-${randomUUID()}`,
    `.serve-restore-${randomUUID()}`,
    `forge-acl-${randomUUID()}`,
  ].map((name) => makeLeftover(f.temp, name, ["state.sqlite"], 48 * HOUR_MS));
  const youngLegacy = makeLeftover(
    f.temp,
    `.forge-inspect-${randomUUID()}`,
    ["state.sqlite"],
    23 * HOUR_MS,
  );

  await inspectOpen(f.storeDir, f.path);

  expect(nodeFs.existsSync(removable)).toBe(false);
  for (const kept of [
    live,
    young,
    freshChild,
    matchingLink,
    linkTarget,
    join(linkTarget, "state.sqlite"),
    withInnerLink,
    innerTarget,
    unexpected,
    join(unexpected, "notes.txt"),
    ...nonMatching,
    youngLegacy,
  ])
    expect(nodeFs.existsSync(kept)).toBe(true);
}, 30_000);

test.skipIf(process.platform === "win32").each([
  ["temp folder others can rename in", 0o777, 0o700, true],
  ["sticky temp folder", 0o1777, 0o700, false],
  ["leftover others can write to", 0o700, 0o777, true],
] as const)(
  "cleanup trusts only paths other users cannot replace: %s",
  async (_name, tempMode, folderMode, kept) => {
    using f = storeFixture("DELETE");
    using _temp = useTemp(f.temp);
    const leftover = makeLeftover(
      f.temp,
      `.forge-inspect-${await deadPid()}-${randomUUID()}`,
      ["state.sqlite"],
      2 * HOUR_MS,
    );
    nodeFs.chmodSync(leftover, folderMode);
    nodeFs.chmodSync(f.temp, tempMode);
    expect(await readCopySequence(f.path)).toBe(42);
    expect(nodeFs.existsSync(join(leftover, "state.sqlite"))).toBe(kept);
  },
  30_000,
);

test("readStoreCopy removes an old-style leftover older than 24 hours", async () => {
  using f = storeFixture("DELETE");
  using _temp = useTemp(f.temp);
  const legacy = makeLeftover(
    f.temp,
    `.forge-inspect-${randomUUID()}`,
    ["state.sqlite", "state.sqlite-wal"],
    25 * HOUR_MS,
  );
  expect(await readCopySequence(f.path)).toBe(42);
  expect(nodeFs.existsSync(legacy)).toBe(false);
}, 30_000);

test("an unremovable leftover folder does not fail inspection or leak paths", async () => {
  using f = storeFixture("WAL");
  using _temp = useTemp(f.temp);
  const dead = await deadPid();
  const locked = makeLeftover(
    f.temp,
    `.forge-inspect-${dead}-${randomUUID()}`,
    ["state.sqlite"],
    2 * HOUR_MS,
  );
  const removable = makeLeftover(
    f.temp,
    `.forge-inspect-${dead}-${randomUUID()}`,
    ["state.sqlite"],
    2 * HOUR_MS,
  );
  let output = "";
  const stdout = spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
  const stderr = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
  let holdFd: number | undefined;
  let restoreUnlink: (() => void) | undefined;
  if (process.platform === "win32")
    holdFd = nodeFs.openSync(join(locked, "state.sqlite"), "r");
  else if (process.geteuid?.() === 0) {
    const realUnlink = nodeFs.unlinkSync;
    const spy = spyOn(nodeFs, "unlinkSync").mockImplementation((target) => {
      if (String(target).startsWith(locked))
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      return realUnlink(target);
    });
    restoreUnlink = () => spy.mockRestore();
  } else nodeFs.chmodSync(locked, 0o500);
  try {
    await inspectOpen(f.storeDir, f.path);
    expect(nodeFs.existsSync(locked)).toBe(true);
    expect(nodeFs.existsSync(removable)).toBe(false);
    expect(output).not.toContain(f.temp);
    expect(output).not.toContain(".forge-inspect-");
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
    restoreUnlink?.();
    if (holdFd !== undefined) nodeFs.closeSync(holdFd);
    if (process.platform !== "win32") nodeFs.chmodSync(locked, 0o700);
  }
}, 30_000);

test("normal open without copy does not scan temp and copy scans at most once per process", async () => {
  using f = storeFixture("DELETE");
  using _temp = useTemp(f.temp);
  const dead = await deadPid();
  const firstLeftover = makeLeftover(
    f.temp,
    `.forge-inspect-${dead}-${randomUUID()}`,
    ["state.sqlite"],
    2 * HOUR_MS,
  );
  const realReaddir = nodeFs.readdirSync;
  let tempScans = 0;
  let totalScans = 0;
  const readdir = spyOn(nodeFs, "readdirSync").mockImplementation(((
    target: nodeFs.PathLike,
    options?: Parameters<typeof realReaddir>[1],
  ) => {
    totalScans++;
    if (resolve(String(target)) === resolve(f.temp)) tempScans++;
    return realReaddir(target, options as undefined);
  }) as typeof realReaddir);
  try {
    await inspectOpen(f.storeDir, f.path);
    const ro = await createSqliteStore(f.storeDir).open({
      path: f.path,
      readOnly: true,
    });
    if (!ro.ok) throw new Error(ro.unavailable.reason);
    await ro.handle.close();
    expect(totalScans).toBe(0);
    expect(tempScans).toBe(0);
    expect(nodeFs.existsSync(firstLeftover)).toBe(true);
    expect(await readCopySequence(f.path)).toBe(42);
    expect(tempScans).toBe(1);
    expect(nodeFs.existsSync(firstLeftover)).toBe(false);
    const secondLeftover = makeLeftover(
      f.temp,
      `.forge-inspect-${dead}-${randomUUID()}`,
      ["state.sqlite"],
      2 * HOUR_MS,
    );
    expect(await readCopySequence(f.path)).toBe(42);
    expect(tempScans).toBe(1);
    expect(nodeFs.existsSync(secondLeftover)).toBe(true);
  } finally {
    readdir.mockRestore();
  }
}, 30_000);

test("EPERM on process probe and foreign POSIX owner keep the leftover folder", async () => {
  using f = storeFixture("DELETE");
  using _temp = useTemp(f.temp);
  const epermPid = 2_000_000_001;
  const dead = await deadPid();
  const epermFolder = makeLeftover(
    f.temp,
    `.forge-inspect-${epermPid}-${randomUUID()}`,
    ["state.sqlite"],
    2 * HOUR_MS,
  );
  const owned = makeLeftover(
    f.temp,
    `.forge-inspect-${dead}-${randomUUID()}`,
    ["state.sqlite"],
    2 * HOUR_MS,
  );
  const foreignFolder =
    process.platform === "win32"
      ? undefined
      : makeLeftover(
          f.temp,
          `.forge-inspect-${dead}-${randomUUID()}`,
          ["state.sqlite"],
          2 * HOUR_MS,
        );
  const realKill = process.kill.bind(process);
  const killSpy = spyOn(process, "kill").mockImplementation(
    (pid: number, signal?: string | number) => {
      if (pid === epermPid && signal === 0)
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      return realKill(pid, signal);
    },
  );
  const realLstat = nodeFs.lstatSync;
  const lstatSpy =
    foreignFolder === undefined
      ? undefined
      : spyOn(nodeFs, "lstatSync").mockImplementation(((
          target: nodeFs.PathLike,
          options?: Parameters<typeof realLstat>[1],
        ) => {
          const info = realLstat(target, options as undefined);
          if (!info || resolve(String(target)) !== resolve(foreignFolder))
            return info;
          return new Proxy(info, {
            get(statTarget, property) {
              if (property === "uid") {
                const uid: unknown = Reflect.get(statTarget, "uid", statTarget);
                if (typeof uid === "bigint") return uid + 1n;
                if (typeof uid === "number") return uid + 1;
                return uid;
              }
              const value: unknown = Reflect.get(
                statTarget,
                property,
                statTarget,
              );
              if (typeof value !== "function") return value;
              const bound = (...args: readonly unknown[]): unknown =>
                Reflect.apply(value, statTarget, args);
              return bound;
            },
          });
        }) as typeof realLstat);
  try {
    expect(await readCopySequence(f.path)).toBe(42);
    expect(nodeFs.existsSync(owned)).toBe(false);
    expect(nodeFs.existsSync(epermFolder)).toBe(true);
    if (foreignFolder !== undefined)
      expect(nodeFs.existsSync(foreignFolder)).toBe(true);
  } finally {
    lstatSpy?.mockRestore();
    killSpy.mockRestore();
  }
}, 30_000);
