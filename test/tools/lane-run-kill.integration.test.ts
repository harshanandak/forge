import {
  afterAll,
  afterEach,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import * as attribution from "./cleanup-attribution.ts";
import { laneRunFixtures, OWNED_PROCESS } from "./lane-run-fixture.ts";
import {
  killOwned,
  killWindowsTree,
  own,
  ownedRecord,
  processStartTime,
} from "./owned-process.ts";

setDefaultTimeout(30_000);
const COARSEST_START_TIME_STEP_MS = 1_100;
const { fixture, killFixture, children, cleanupEach, cleanupAll } =
  laneRunFixtures();
afterEach(cleanupEach);
afterAll(cleanupAll);

function selfRecorded(root: string) {
  const child = spawn(
    process.execPath,
    [
      "-e",
      `const {own,processStartTime}=await import(${JSON.stringify(OWNED_PROCESS)});own(${JSON.stringify(root)},process.pid,processStartTime(process.pid));process.stdin.pipe(process.stdout);`,
    ],
    { stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
  );
  const exited = once(child, "exit").then(() => "exited");
  child.stdin.on("error", () => {});
  const answer = () => {
    const reply = once(child.stdout, "data").then(String);
    child.stdin.write("alive");
    return Promise.race([reply, exited]);
  };
  const stop = async () => {
    child.kill("SIGKILL");
    await exited;
  };
  return { child, pid: child.pid!, answer, stop };
}

test("a record published by an exited process does not authorise killing the live process that has its id", async () => {
  const { root } = fixture();
  const publisher = selfRecorded(root);
  try {
    expect(await publisher.answer()).toBe("alive");
  } finally {
    await publisher.stop();
  }
  const published = readFileSync(ownedRecord(root, publisher.pid), "utf8");
  await Bun.sleep(COARSEST_START_TIME_STEP_MS);
  const stranger = selfRecorded(root);
  try {
    expect(await stranger.answer()).toBe("alive");
    own(root, stranger.pid, published);
    killFixture(stranger.pid);
    expect(await stranger.answer()).toBe("alive");
  } finally {
    await stranger.stop();
  }
});

test("cleanup ends a live process that recorded its own id and start time", async () => {
  const owned = selfRecorded(fixture().root);
  try {
    expect(await owned.answer()).toBe("alive");
    killFixture(owned.pid);
    expect(await owned.answer()).toBe("exited");
  } finally {
    await owned.stop();
  }
});

test("cleanup names a live process whose start time could not be read and leaves it running", async () => {
  const { root } = fixture();
  const unread = selfRecorded(root);
  try {
    expect(await unread.answer()).toBe("alive");
    own(root, unread.pid, undefined);
    await expect(cleanupEach()).rejects.toThrow(
      `their start time could not be read when they were recorded: PID ${unread.pid}`,
    );
    expect(await unread.answer()).toBe("alive");
  } finally {
    await unread.stop();
  }
});

test("a live process is killed by id only with the start time it was recorded with", async () => {
  const live = selfRecorded(fixture().root);
  try {
    expect(await live.answer()).toBe("alive");
    const started = processStartTime(live.pid);
    expect(started).toBeString();
    for (const other of [undefined, `${started}0`]) {
      expect(killOwned(live.pid, other)).toBe(false);
      expect(await live.answer()).toBe("alive");
    }
    expect(killOwned(live.pid, started)).toBe(true);
    expect(await live.answer()).toBe("exited");
  } finally {
    await live.stop();
  }
});

test("cleanup names a process whose unread record is written while cleanup waits for a child", async () => {
  const { root } = fixture();
  const unread = selfRecorded(root);
  const waitedFor = selfRecorded(root);
  try {
    expect(await unread.answer()).toBe("alive");
    expect(await waitedFor.answer()).toBe("alive");
    waitedFor.child.once("exit", () => own(root, unread.pid, undefined));
    children.own(waitedFor.child, () => waitedFor.child.stdin.end());
    await expect(cleanupEach()).rejects.toThrow(
      `their start time could not be read when they were recorded: PID ${unread.pid}`,
    );
    expect(await unread.answer()).toBe("alive");
  } finally {
    await waitedFor.stop();
    await unread.stop();
  }
});

test("a root that is already gone does not stop cleanup of the next root", async () => {
  const gone = fixture().root;
  const next = fixture().root;
  rmSync(gone, { recursive: true });
  await cleanupEach();
  expect(existsSync(next)).toBe(false);
});

test("cleanup reports both a record read error and a live PID in the same root", async () => {
  const { root } = fixture();
  own(root, process.pid, undefined);
  mkdirSync(ownedRecord(root, process.pid + 1));
  const cleanup = cleanupEach();
  await expect(cleanup).rejects.toThrow("EISDIR");
  await expect(cleanup).rejects.toThrow(`PID ${process.pid}`);
}, 30_000);

test("cleanup removes later roots and does not revisit a failed removal", async () => {
  const blocked = fixture().root;
  const next = fixture().root;
  const remove = spyOn(attribution, "cleanupAttribution").mockImplementation(
    (root, cleanup) => {
      if (root === blocked) throw new Error(`Cannot remove ${root}`);
      cleanup();
    },
  );
  try {
    await expect(cleanupEach()).rejects.toThrow(`Cannot remove ${blocked}`);
    expect(existsSync(next)).toBe(false);
    await cleanupEach();
  } finally {
    remove.mockRestore();
    for (const root of [blocked, next])
      rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("cleanup removes the root and reports an unreadable issue-calls file", async () => {
  const { root } = fixture();
  mkdirSync(join(root, "issue-calls"));
  try {
    await expect(cleanupEach()).rejects.toThrow("EISDIR");
    expect(existsSync(root)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("Windows cleanup checks ownership after pinning a recycled id", () => {
  let owner = "fixture";
  const killed: string[] = [];
  killWindowsTree(
    42,
    () => owner === "fixture",
    () => Boolean(killed.push(owner)),
    (_, task) => {
      owner = "stranger";
      return task();
    },
  );
  expect(killed).toEqual([]);
}, 1000);
