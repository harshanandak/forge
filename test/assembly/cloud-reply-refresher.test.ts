import { expect, setDefaultTimeout, test } from "bun:test";
import {
  CLOUD_REPLY_REFRESH_AFTER_MS,
  createCloudReplyRefresher,
} from "../../src/assembly/cloud-refresher.ts";
import type { ReplyCacheRow } from "../../src/ports/reply-cache.ts";

setDefaultTimeout(30_000);

const NOW = Date.UTC(2026, 10, 11);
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

test("a read timestamp ahead of the clock expires as idle", async () => {
  const cache = memoryCache([
    row({ fetchedAt: NOW + 1000, readAt: NOW + 1000 }),
  ]);
  let waits = 0;
  const refresher = createCloudReplyRefresher({
    cache,
    now: () => NOW,
    wait: () => {
      waits += 1;
      return Promise.reject(new Error("refresher did not exit"));
    },
    fetch: () => Promise.reject(new Error("unexpected refresh")),
  });
  await expect(refresher.run()).resolves.toBeUndefined();
  expect(waits).toBe(0);
});
