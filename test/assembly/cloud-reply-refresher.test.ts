import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  credentialStore,
  openCloudFiles,
} from "../../src/assembly/cloud-profile.ts";
import {
  CLOUD_REPLY_REFRESH_AFTER_MS,
  CLOUD_REPLY_REFRESH_IDLE_MS,
  createCloudReplyRefresher,
} from "../../src/assembly/cloud-refresher.ts";
import { CLOUD_REPLY_REFRESH_ENV } from "../../src/assembly/cloud-refresher-launch.ts";
import { runCloudReplyRefresherProcess } from "../../src/assembly/cloud-refresher-process.ts";
import { lockDirectory } from "../../src/adapters/fs/clone-files.ts";
import {
  openReplyCache,
  replyCacheRefresherLockPath,
} from "../../src/adapters/store-sqlite/reply-cache.ts";
import type { ReplyCacheRow } from "../../src/ports/reply-cache.ts";
import * as fx from "./cloud-fixture.ts";

setDefaultTimeout(30_000);

const NOW = Date.UTC(2026, 10, 11);
const KEY = {
  origin: fx.ORIGIN,
  identity: fx.PROJECT_ID,
  project: fx.PROJECT,
};
const ISSUE = {
  id: "forge-1",
  title: "Issue 1",
  status: "open",
  labels: ["a"],
  dependsOn: [],
  createdAt: new Date(NOW).toISOString(),
  updatedAt: new Date(NOW).toISOString(),
  revision: 3,
};
const INPUT = '{"id":"forge-1"}';
const keyOf = (op: string, input: string) => `${op}\0${input}`;

function memoryCache(rows: readonly ReplyCacheRow[]) {
  const stored = new Map(
    rows.map((row) => [keyOf(row.op, row.input), { ...row }]),
  );
  let counter = 1;
  return {
    rows: stored,
    bump() {
      counter += 1;
    },
    hot(since: number, limit: number, ops: readonly string[]) {
      return [...stored.values()]
        .filter((row) => row.readAt >= since && ops.includes(row.op))
        .sort((left, right) => right.readAt - left.readAt)
        .slice(0, limit);
    },
    write(
      op: string,
      input: string,
      result: string,
      fetchedAt: number,
      readAt: number,
      invalidations: number,
    ) {
      if (invalidations !== counter) return;
      const key = keyOf(op, input);
      const row = stored.get(key) ?? {
        op,
        input,
        result,
        fetchedAt,
        readAt: 0,
      };
      row.result = result;
      row.fetchedAt = fetchedAt;
      row.readAt = Math.max(row.readAt, readAt);
      stored.set(key, row);
    },
    invalidations() {
      return counter;
    },
    lastRead() {
      return [...stored.values()].reduce(
        (latest, row) => Math.max(latest, row.readAt),
        0,
      );
    },
  };
}

const row = (change: Partial<ReplyCacheRow> = {}): ReplyCacheRow => ({
  op: "issue.show",
  input: INPUT,
  result: JSON.stringify(ISSUE),
  fetchedAt: NOW,
  readAt: NOW,
  ...change,
});

test("a due hot row is refetched and written with the invalidation counter read before the fetch", async () => {
  const cache = memoryCache([row()]);
  const counters: number[] = [];
  const refresher = createCloudReplyRefresher({
    cache,
    now: () => NOW + CLOUD_REPLY_REFRESH_AFTER_MS,
    wait: () => Promise.resolve(),
    fetch: (_row, _input, invalidations) => {
      counters.push(invalidations);
      return Promise.resolve({ ...ISSUE, revision: 4 });
    },
  });
  await refresher.cycle();
  expect(counters).toEqual([1]);
  expect(cache.rows.get(keyOf("issue.show", INPUT))!.fetchedAt).toBe(
    NOW + CLOUD_REPLY_REFRESH_AFTER_MS,
  );
  expect(cache.rows.get(keyOf("issue.show", INPUT))!.result).toContain(
    '"revision":4',
  );
});

test("a write invalidation during a cloud fetch wins over the refresher write", async () => {
  const cache = memoryCache([row()]);
  const refresher = createCloudReplyRefresher({
    cache,
    now: () => NOW + CLOUD_REPLY_REFRESH_AFTER_MS,
    wait: () => Promise.resolve(),
    fetch: () => {
      cache.bump();
      return Promise.resolve({ ...ISSUE, revision: 4 });
    },
  });
  await refresher.cycle();
  expect(cache.rows.get(keyOf("issue.show", INPUT))!.result).toBe(
    JSON.stringify(ISSUE),
  );
});

test("refreshNow forces a fresh row and rejects an operation outside the cached-read set", async () => {
  const cache = memoryCache([row()]);
  const asked: string[] = [];
  const refresher = createCloudReplyRefresher({
    cache,
    now: () => NOW,
    wait: () => Promise.resolve(),
    fetch: (refreshRow) => {
      asked.push(refreshRow.op);
      return Promise.resolve(ISSUE);
    },
  });
  await refresher.cycle();
  expect(asked).toHaveLength(0);
  await refresher.refreshNow([
    { op: "issue.show", input: INPUT },
    { op: "issue.claim", input: INPUT },
  ]);
  expect(asked).toEqual(["issue.show"]);
});

test("the loop backs off after a failed refresh and exits when the cache goes idle", async () => {
  const cache = memoryCache([row()]);
  let readable: number | undefined;
  const waits: number[] = [];
  const originalLastRead = cache.lastRead.bind(cache);
  cache.lastRead = () => readable ?? originalLastRead();
  const refresher = createCloudReplyRefresher({
    cache,
    now: () => NOW + CLOUD_REPLY_REFRESH_AFTER_MS,
    wait: (ms) => {
      waits.push(ms);
      readable = 0;
      return Promise.resolve();
    },
    fetch: () => Promise.reject(new Error("cloud down")),
  });
  await refresher.run();
  expect(waits).toEqual([2_000]);
});

const configEnv = (s: fx.Sandbox) => ({
  [CLOUD_REPLY_REFRESH_ENV]: JSON.stringify({
    schema: 1,
    ...KEY,
    home: s.home,
    device: "dev-1",
  }),
});
const answer = () =>
  fx.json({
    ok: true,
    op: "issue.show",
    status: "OK",
    result: ISSUE,
    warnings: [],
  });

async function seeded(s: fx.Sandbox, readAt: number): Promise<void> {
  await credentialStore(openCloudFiles(s.home)).save(fx.entry(NOW));
  const cache = await openReplyCache(s.home, KEY);
  if (cache === undefined) throw new Error("reply cache did not open");
  try {
    cache.write(
      "issue.show",
      INPUT,
      JSON.stringify(ISSUE),
      NOW,
      readAt,
      cache.invalidations(),
    );
  } finally {
    cache.close();
  }
}

function refresherClock(start: number, net: ReturnType<typeof fx.network>) {
  let time = start;
  return {
    now: () => time,
    wait: (ms: number) => {
      time += net.calls.length === 0 ? ms : CLOUD_REPLY_REFRESH_IDLE_MS;
      return Promise.resolve();
    },
  };
}

test("the process refreshes through the bound origin and exits idle without touching write authority", async () => {
  const s = fx.sandbox();
  try {
    const readAt = NOW + CLOUD_REPLY_REFRESH_AFTER_MS;
    await seeded(s, readAt);
    const net = fx.network(() => answer());
    const clock = refresherClock(readAt, net);
    const result = await runCloudReplyRefresherProcess(configEnv(s), {
      now: clock.now,
      wait: clock.wait,
      fetch: net.fetch,
    });
    expect(result).toBe("idle");
    expect(net.calls.length).toBe(1);
    expect((net.calls[0]!.body as { op: string }).op).toBe("issue.show");
    expect(net.calls.map((call) => call.url)).toEqual([
      `${fx.ORIGIN}/p/${fx.PROJECT}/command`,
    ]);
    const cache = await openReplyCache(s.home, KEY);
    try {
      expect(cache!.read("issue.show", INPUT, readAt)).toBeDefined();
    } finally {
      cache!.close();
    }
  } finally {
    s.close();
  }
});

test("a second process start sees the live lock and attaches without a cloud request", async () => {
  const s = fx.sandbox();
  try {
    await seeded(s, NOW);
    const lockPath = replyCacheRefresherLockPath(s.home, KEY);
    const held = lockDirectory(lockPath);
    const net = fx.network(() => answer());
    try {
      await expect(
        runCloudReplyRefresherProcess(configEnv(s), { fetch: net.fetch }),
      ).resolves.toBe("attached");
    } finally {
      held.release();
    }
    expect(net.calls).toHaveLength(0);
  } finally {
    s.close();
  }
});

test("a stale lock left by a dead process is recovered", async () => {
  const s = fx.sandbox();
  try {
    const readAt = NOW + CLOUD_REPLY_REFRESH_AFTER_MS;
    await seeded(s, readAt);
    const lockPath = replyCacheRefresherLockPath(s.home, KEY);
    const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},10000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    await new Promise<void>((resolve) => child.once("spawn", resolve));
    mkdirSync(lockPath, { recursive: true });
    writeFileSync(join(lockPath, `owner-${child.pid}-${randomUUID()}`), "");
    child.kill();
    await new Promise<void>((resolve) => child.once("exit", resolve));
    const net = fx.network(() => answer());
    const clock = refresherClock(readAt, net);
    await expect(
      runCloudReplyRefresherProcess(configEnv(s), {
        now: clock.now,
        wait: clock.wait,
        fetch: net.fetch,
      }),
    ).resolves.toBe("idle");
    expect(net.calls.length).toBe(1);
  } finally {
    s.close();
  }
});

test("missing credentials exit quietly, release the lock and make no cloud request", async () => {
  const s = fx.sandbox();
  try {
    const cache = await openReplyCache(s.home, KEY);
    cache?.close();
    const net = fx.network(() => answer());
    await expect(
      runCloudReplyRefresherProcess(configEnv(s), { fetch: net.fetch }),
    ).resolves.toBe("credentials");
    expect(net.calls).toHaveLength(0);
    expect(existsSync(replyCacheRefresherLockPath(s.home, KEY))).toBe(false);
  } finally {
    s.close();
  }
});
