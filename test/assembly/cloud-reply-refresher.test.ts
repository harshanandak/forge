import { expect, setDefaultTimeout, test } from "bun:test";
import {
  CLOUD_REPLY_REFRESH_AFTER_MS,
  CLOUD_REPLY_REFRESH_CYCLE_MS,
  CLOUD_REPLY_REFRESH_IDLE_MS,
  cloudReplyChangedTargets,
  cloudReplyResyncTargets,
  createCloudReplyRefreshCapacity,
  createCloudReplyRefresher,
} from "../../src/assembly/cloud-refresher.ts";
import { CLOUD_REPLY_FRESH_MS } from "../../src/assembly/cloud-reply-reads.ts";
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
const flush = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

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
    invalidate(ops: readonly string[]) {
      counter += 1;
      for (const storedRow of stored.values()) {
        if (ops.includes(storedRow.op)) storedRow.fetchedAt = 0;
      }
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
      if (invalidations !== counter) return false;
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
      return true;
    },
    confirm(op: string, input: string, fetchedAt: number, at: number) {
      const row = stored.get(keyOf(op, input));
      if (row === undefined || row.fetchedAt !== fetchedAt) return false;
      row.fetchedAt = at;
      return true;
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

test("pushed issue hints select matching show rows and every hot list row", () => {
  const targets = cloudReplyChangedTargets(
    [
      row(),
      row({ input: '{"id":"work-1"}' }),
      row({ input: '{"id":"forge-2"}' }),
      row({ op: "issue.list", input: "{}" }),
      row({ op: "issue.ready", input: '{"status":"open"}' }),
      row({ op: "issue.blocked", input: '{"label":["a"]}' }),
      row({ input: "not-json" }),
    ],
    ["forge-1"],
  );
  expect(targets).toEqual([
    { op: "issue.show", input: INPUT },
    { op: "issue.show", input: '{"id":"work-1"}' },
    { op: "issue.list", input: "{}" },
    { op: "issue.ready", input: '{"status":"open"}' },
    { op: "issue.blocked", input: '{"label":["a"]}' },
  ]);
  expect(
    cloudReplyChangedTargets([row({ op: "issue.list", input: "{}" })], []),
  ).toEqual([]);
});

test("refreshNow coalesces duplicate forced targets and keeps distinct targets one per cycle", async () => {
  const cache = memoryCache([]);
  const secondInput = '{"id":"forge-2"}';
  const waits: { ms: number; resolve: () => void }[] = [];
  const fetched: string[] = [];
  let releaseFirst!: () => void;
  const firstReply = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const refresher = createCloudReplyRefresher({
    cache,
    now: () => NOW,
    wait: (ms) =>
      new Promise<void>((resolve) => {
        waits.push({ ms, resolve });
      }),
    fetch: (refreshRow) => {
      fetched.push(refreshRow.input);
      return fetched.length === 1
        ? firstReply.then(() => ISSUE)
        : Promise.resolve(ISSUE);
    },
  });
  const draining = refresher.refreshNow([{ op: "issue.show", input: INPUT }]);
  void refresher.refreshNow([{ op: "issue.show", input: INPUT }]);
  void refresher.refreshNow([{ op: "issue.show", input: secondInput }]);
  await flush();
  expect(fetched).toEqual([INPUT]);
  releaseFirst();
  await flush();
  expect(waits.map(({ ms }) => ms)).toEqual([CLOUD_REPLY_REFRESH_CYCLE_MS]);
  waits[0]!.resolve();
  await flush();
  expect(fetched).toEqual([INPUT, secondInput]);
  await expect(draining).resolves.toEqual({
    refreshed: targetKeys(1),
    dropped: [],
  });
});

test("refreshNow paces forced refreshes from their serialized starts", async () => {
  const secondInput = '{"id":"forge-2"}';
  let time = NOW;
  const cache = memoryCache([
    row({ fetchedAt: NOW - CLOUD_REPLY_REFRESH_AFTER_MS }),
  ]);
  const waits: { ms: number; resolve: () => void }[] = [];
  const fetched: string[] = [];
  let releasePolling!: () => void;
  const pollingReply = new Promise<void>((resolve) => {
    releasePolling = resolve;
  });
  const refresher = createCloudReplyRefresher({
    cache,
    now: () => time,
    wait: (ms) =>
      new Promise<void>((resolve) => {
        waits.push({ ms, resolve });
      }),
    fetch: (refreshRow) => {
      fetched.push(refreshRow.input);
      return fetched.length === 1
        ? pollingReply.then(() => ISSUE)
        : Promise.resolve(ISSUE);
    },
  });
  const polling = refresher.cycle();
  await flush();
  expect(fetched).toEqual([INPUT]);
  const draining = refresher.refreshNow([
    { op: "issue.show", input: INPUT },
    { op: "issue.show", input: secondInput },
  ]);
  await flush();
  time += CLOUD_REPLY_REFRESH_AFTER_MS;
  releasePolling();
  await flush();
  expect(fetched).toEqual([INPUT, INPUT]);
  expect(waits.map(({ ms }) => ms)).toEqual([CLOUD_REPLY_REFRESH_CYCLE_MS]);
  waits[0]!.resolve();
  await flush();
  expect(fetched).toEqual([INPUT, INPUT, secondInput]);
  await expect(draining).resolves.toEqual({
    refreshed: targetKeys(1, 2),
    dropped: [],
  });
  await expect(polling).resolves.toBeUndefined();
});

test("refreshNow requeues a target hinted again while its refresh is in flight", async () => {
  const cache = memoryCache([]);
  const waits: { ms: number; resolve: () => void }[] = [];
  const fetched: string[] = [];
  let releaseFirst!: () => void;
  const firstReply = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const refresher = createCloudReplyRefresher({
    cache,
    now: () => NOW,
    wait: (ms) =>
      new Promise<void>((resolve) => {
        waits.push({ ms, resolve });
      }),
    fetch: (refreshRow) => {
      fetched.push(refreshRow.input);
      return fetched.length === 1
        ? firstReply.then(() => ISSUE)
        : Promise.resolve(ISSUE);
    },
  });
  const draining = refresher.refreshNow([{ op: "issue.show", input: INPUT }]);
  await flush();
  expect(fetched).toEqual([INPUT]);
  void refresher.refreshNow([{ op: "issue.show", input: INPUT }]);
  releaseFirst();
  await flush();
  expect(waits.map(({ ms }) => ms)).toEqual([CLOUD_REPLY_REFRESH_CYCLE_MS]);
  waits[0]!.resolve();
  await flush();
  expect(fetched).toEqual([INPUT, INPUT]);
  await expect(draining).resolves.toEqual({
    refreshed: targetKeys(1),
    dropped: [],
  });
});

test("refreshNow caps a burst of distinct forced targets at the hot working-set size", async () => {
  const cache = memoryCache([]);
  const fetched: string[] = [];
  const refresher = createCloudReplyRefresher({
    cache,
    now: () => NOW,
    wait: () => Promise.resolve(),
    fetch: (refreshRow) => {
      fetched.push(refreshRow.input);
      return Promise.resolve(ISSUE);
    },
  });
  await refresher.refreshNow(
    [0, 1, 2, 3, 4, 5].map((n) => ({
      op: "issue.show",
      input: `{"id":"forge-${n}"}`,
    })),
  );
  expect(fetched).toEqual([0, 1, 2, 3].map((n) => `{"id":"forge-${n}"}`));
});

test("two engines sharing one capacity cap their combined forced targets at the hot limit", async () => {
  const capacity = createCloudReplyRefreshCapacity();
  const fetchedA: string[] = [];
  const fetchedB: string[] = [];
  const make = (fetched: string[]) =>
    createCloudReplyRefresher({
      cache: memoryCache([]),
      now: () => NOW,
      wait: () => Promise.resolve(),
      capacity,
      fetch: (refreshRow) => {
        fetched.push(refreshRow.input);
        return Promise.resolve(ISSUE);
      },
    });
  const targets = (prefix: string) =>
    [0, 1, 2].map((n) => ({
      op: "issue.show",
      input: `{"id":"${prefix}-${n}"}`,
    }));
  await Promise.all([
    make(fetchedA).refreshNow(targets("a")),
    make(fetchedB).refreshNow(targets("b")),
  ]);
  expect(fetchedA).toHaveLength(3);
  expect(fetchedB).toHaveLength(1);
  expect(fetchedA.length + fetchedB.length).toBe(4);
});

test("a released fetch slot goes to the next waiter and a later caller cannot take it first", async () => {
  const capacity = createCloudReplyRefreshCapacity(1);
  await capacity.acquireFetch();
  let second = false;
  let third = false;
  const waitingSecond = capacity.acquireFetch().then(() => {
    second = true;
  });
  capacity.releaseFetch();
  const waitingThird = capacity.acquireFetch().then(() => {
    third = true;
  });
  await waitingSecond;
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  expect(second).toBe(true);
  expect(third).toBe(false);
  capacity.releaseFetch();
  await waitingThird;
  expect(third).toBe(true);
});

test("a forced drain that fails releases every slot it still holds", async () => {
  const capacity = createCloudReplyRefreshCapacity();
  const refresher = createCloudReplyRefresher({
    cache: memoryCache([]),
    now: () => NOW,
    wait: () => Promise.reject(new Error("wait failed")),
    capacity,
    fetch: () => Promise.resolve(ISSUE),
  });
  const targets = [0, 1, 2].map((n) => ({
    op: "issue.show",
    input: `{"id":"forge-${n}"}`,
  }));
  await expect(refresher.refreshNow(targets)).rejects.toThrow("wait failed");
  for (let slot = 0; slot < 4; slot++)
    expect(capacity.admitForced()).toBe(true);
  expect(capacity.admitForced()).toBe(false);
});

test("a refresher stopped while it waits for a fetch slot never fetches or writes and settles", async () => {
  const capacity = createCloudReplyRefreshCapacity(1);
  await capacity.acquireFetch();
  const cache = memoryCache([row()]);
  let fetched = 0;
  const refresher = createCloudReplyRefresher({
    cache,
    now: () => NOW + CLOUD_REPLY_REFRESH_AFTER_MS,
    wait: () => Promise.resolve(),
    capacity,
    fetch: () => {
      fetched += 1;
      return Promise.resolve({ ...ISSUE, revision: 9 });
    },
  });
  const cycling = refresher.cycle();
  await flush();
  refresher.stop();
  await cycling;
  await refresher.settle();
  capacity.releaseFetch();
  expect(fetched).toBe(0);
  expect(cache.rows.get(keyOf("issue.show", INPUT))!.fetchedAt).toBe(NOW);
  await capacity.acquireFetch();
});

test("a forced drain waiting for its turn when the refresher stops fetches nothing and frees its slots", async () => {
  const capacity = createCloudReplyRefreshCapacity();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let fetched = 0;
  const refresher = createCloudReplyRefresher({
    cache: memoryCache([]),
    now: () => NOW,
    wait: () => gate,
    capacity,
    fetch: () => {
      fetched += 1;
      return Promise.resolve(ISSUE);
    },
  });
  const targets = [0, 1].map((n) => ({
    op: "issue.show",
    input: `{"id":"forge-${n}"}`,
  }));
  const draining = refresher.refreshNow(targets);
  await flush();
  expect(fetched).toBe(1);
  refresher.stop();
  release();
  await draining;
  expect(fetched).toBe(1);
  for (let slot = 0; slot < 4; slot++)
    expect(capacity.admitForced()).toBe(true);
});

test("the invalidation counter and fetch time are read after the fetch slot is granted", async () => {
  const capacity = createCloudReplyRefreshCapacity(1);
  await capacity.acquireFetch();
  const cache = memoryCache([row()]);
  let time = NOW + CLOUD_REPLY_REFRESH_AFTER_MS;
  const seen: number[] = [];
  const refresher = createCloudReplyRefresher({
    cache,
    now: () => time,
    wait: () => Promise.resolve(),
    capacity,
    fetch: (_row, _input, invalidations) => {
      seen.push(invalidations);
      return Promise.resolve({ ...ISSUE, revision: 4 });
    },
  });
  const cycling = refresher.cycle();
  await flush();
  cache.bump();
  time += 1_000;
  capacity.releaseFetch();
  await cycling;
  expect(seen).toEqual([2]);
  expect(cache.rows.get(keyOf("issue.show", INPUT))!.fetchedAt).toBe(
    NOW + CLOUD_REPLY_REFRESH_AFTER_MS + 1_000,
  );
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

test("the run loop keeps cycling after an invalidate and re-fetches the stale hot row on its next cycle instead of exiting idle", async () => {
  const cache = memoryCache([row()]);
  let time = NOW;
  const waits: number[] = [];
  const fetched: string[] = [];
  const refresher = createCloudReplyRefresher({
    cache,
    now: () => time,
    wait: (ms) => {
      waits.push(ms);
      if (waits.length === 1) {
        cache.invalidate(["issue.show"]);
        time += CLOUD_REPLY_REFRESH_CYCLE_MS;
      } else {
        time += CLOUD_REPLY_REFRESH_IDLE_MS;
      }
      return Promise.resolve();
    },
    fetch: (refreshRow) => {
      fetched.push(refreshRow.input);
      return Promise.resolve({ ...ISSUE, revision: 4 });
    },
  });
  await refresher.run();
  expect(waits).toEqual([
    CLOUD_REPLY_REFRESH_CYCLE_MS,
    CLOUD_REPLY_REFRESH_CYCLE_MS,
  ]);
  expect(fetched).toEqual([INPUT]);
  const stored = cache.rows.get(keyOf("issue.show", INPUT))!;
  expect(stored.result).toContain('"revision":4');
  expect(stored.fetchedAt).toBe(NOW + CLOUD_REPLY_REFRESH_CYCLE_MS);
  expect(stored.readAt).toBe(NOW);
  expect(cache.lastRead()).toBe(NOW);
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

function forcedFixture(
  capacity = createCloudReplyRefreshCapacity(),
  gate = Promise.resolve(),
) {
  const fetched: string[] = [];
  const refresher = createCloudReplyRefresher({
    capacity,
    cache: memoryCache([]),
    now: () => NOW,
    wait: () => Promise.resolve(),
    fetch: async (target) => {
      fetched.push(target.input);
      await gate;
      return ISSUE;
    },
  });
  return { refresher, fetched };
}

const hotTargets = (...ids: number[]) =>
  cloudReplyResyncTargets(
    ids.map((id) => row({ input: JSON.stringify({ id: `forge-${id}` }) })),
  );
const targetKeys = (...ids: number[]) =>
  hotTargets(...ids).map((target) => keyOf(target.op, target.input));

test("an ordinary hint gets a turn before another project's resync backlog drains", async () => {
  const capacity = createCloudReplyRefreshCapacity(1);
  const gate = Promise.withResolvers<void>();
  const hold = Promise.withResolvers<void>();
  const busy = forcedFixture(capacity, gate.promise);
  const waiting = forcedFixture(capacity, hold.promise);
  const resync = busy.refresher.refreshNow(hotTargets(1, 2, 3), "resync");
  await flush();
  const hint = waiting.refresher.refreshNow(hotTargets(4));
  await flush();
  expect(waiting.fetched).toEqual([]);
  gate.resolve();
  await flush();
  expect(waiting.fetched).toEqual(hotTargets(4).map((target) => target.input));
  expect(busy.fetched.length).toBeLessThan(3);
  hold.resolve();
  expect(await hint).toEqual({ refreshed: targetKeys(4), dropped: [] });
  expect((await resync).refreshed).toEqual(targetKeys(1, 2, 3));
});

test("ordinary hints blocked by the pool share one bounded set of waiting keys", async () => {
  const capacity = createCloudReplyRefreshCapacity(1);
  expect(capacity.admitForced()).toBe(true);
  const { refresher, fetched } = forcedFixture(capacity);
  const first = refresher.refreshNow(hotTargets(1, 2, 3));
  const second = refresher.refreshNow(hotTargets(3, 4, 5));
  capacity.releaseForced();
  expect(await first).toEqual({ refreshed: targetKeys(1, 2, 3), dropped: [] });
  expect(await second).toEqual({
    refreshed: targetKeys(3, 4),
    dropped: targetKeys(5),
  });
  expect(fetched).toEqual(hotTargets(1, 2, 3, 4).map((target) => target.input));
  expect(capacity.admitForced()).toBe(true);
  expect(capacity.admitForced()).toBe(false);
});

test("stopping a waiting project cancels its hint before the forced slot returns", async () => {
  const capacity = createCloudReplyRefreshCapacity(1);
  expect(capacity.admitForced()).toBe(true);
  const { refresher, fetched } = forcedFixture(capacity);
  const hint = refresher.refreshNow(hotTargets(1));
  refresher.stop();
  await refresher.settle();
  expect(await hint).toEqual({ refreshed: [], dropped: targetKeys(1) });
  capacity.releaseForced();
  await flush();
  expect(fetched).toEqual([]);
  expect(capacity.admitForced()).toBe(true);
});

test("resync joining a waiting ordinary hint still reports a failed fetch as dropped", async () => {
  const capacity = createCloudReplyRefreshCapacity(1);
  expect(capacity.admitForced()).toBe(true);
  const gate = Promise.withResolvers<void>();
  const { refresher, fetched } = forcedFixture(capacity, gate.promise);
  const hint = refresher.refreshNow(hotTargets(1));
  const resync = refresher.refreshNow(hotTargets(1), "resync");
  capacity.releaseForced();
  await flush();
  gate.reject(new Error("cloud down"));
  const dropped = { refreshed: [], dropped: targetKeys(1) };
  expect(await Promise.all([hint, resync])).toEqual([dropped, dropped]);
  expect(fetched).toEqual([INPUT]);
});

test("resync refreshes three new hot rows after a full forced queue", async () => {
  const { refresher, fetched } = forcedFixture();
  const first = refresher.refreshNow(hotTargets(1, 2, 3, 4));
  const result = await refresher.refreshNow(hotTargets(5, 6, 7), "resync");
  await first;
  expect(result).toEqual({ refreshed: targetKeys(5, 6, 7), dropped: [] });
  expect(fetched).toEqual(
    hotTargets(1, 2, 3, 4, 5, 6, 7).map((target) => target.input),
  );
});

test("refreshNow reports distinct overflow keys dropped from an ordinary burst", async () => {
  const { refresher } = forcedFixture();
  expect(await refresher.refreshNow(hotTargets(1, 2, 3, 4, 5, 6))).toEqual({
    refreshed: targetKeys(1, 2, 3, 4),
    dropped: targetKeys(5, 6),
  });
});

test("resync waits for four in-flight engines without evicting their fetches", async () => {
  const capacity = createCloudReplyRefreshCapacity();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const active = [1, 2, 3, 4].map((id) => {
    const { refresher, fetched } = forcedFixture(capacity, gate);
    return { fetched, done: refresher.refreshNow(hotTargets(id)) };
  });
  await flush();
  for (const engine of active) expect(engine.fetched).toHaveLength(1);
  const { refresher, fetched } = forcedFixture(capacity);
  const result = refresher.refreshNow(hotTargets(5, 6, 7), "resync");
  await flush();
  expect(fetched).toEqual([]);
  release();
  for (const engine of active)
    expect((await engine.done).refreshed).toHaveLength(1);
  expect((await result).refreshed).toEqual(targetKeys(5, 6, 7));
});

test("resync shares queued and pending keys once and returns every forced slot", async () => {
  const capacity = createCloudReplyRefreshCapacity();
  const { refresher, fetched } = forcedFixture(capacity);
  const first = refresher.refreshNow(hotTargets(1, 2, 3, 4));
  const repeat = () => refresher.refreshNow(hotTargets(4, 5), "resync");
  const [, a, b] = await Promise.all([first, repeat(), repeat()]);
  expect(a.refreshed).toEqual(targetKeys(4, 5));
  expect(b).toEqual(a);
  expect(fetched).toEqual(
    hotTargets(1, 2, 3, 4, 5).map((target) => target.input),
  );
  for (let i = 0; i < 4; i++) expect(capacity.admitForced()).toBe(true);
  expect(capacity.admitForced()).toBe(false);
});

test("a failed fetch reports pending resync keys and admitted keys to both callers", async () => {
  const gate = Promise.withResolvers<void>();
  const { refresher } = forcedFixture(undefined, gate.promise);
  const first = refresher.refreshNow(hotTargets(1, 2, 3, 4));
  const pending = refresher.refreshNow(hotTargets(5, 6, 7), "resync");
  await flush();
  gate.reject(new Error("cloud down"));
  expect(await Promise.all([first, pending])).toEqual([
    { refreshed: [], dropped: targetKeys(1, 2, 3, 4) },
    { refreshed: [], dropped: targetKeys(5, 6, 7) },
  ]);
});

test("refreshNow drops a target invalidated during its fetch", async () => {
  const cache = memoryCache([row()]);
  const refresher = createCloudReplyRefresher({
    cache,
    now: () => NOW,
    wait: () => Promise.resolve(),
    fetch: () => {
      cache.invalidate(["issue.show"]);
      return Promise.resolve(ISSUE);
    },
  });
  expect(await refresher.refreshNow([row()])).toEqual({
    refreshed: [],
    dropped: [keyOf("issue.show", INPUT)],
  });
});

test("a hottest row that throws does not starve other due rows and is retried when alone", async () => {
  const hot = '{"id":"forge-1"}';
  const healthyA = '{"id":"forge-2"}';
  const healthyB = '{"id":"forge-3"}';
  const dueAt = NOW - CLOUD_REPLY_REFRESH_AFTER_MS;
  const cache = memoryCache([
    row({ input: hot, fetchedAt: dueAt, readAt: NOW }),
    row({ input: healthyA, fetchedAt: dueAt, readAt: NOW - 1 }),
    row({ input: healthyB, fetchedAt: dueAt, readAt: NOW - 2 }),
  ]);
  const asked: string[] = [];
  const refresher = createCloudReplyRefresher({
    cache,
    now: () => NOW,
    wait: () => Promise.resolve(),
    fetch: (target) => {
      asked.push(target.input);
      if (target.input === hot) return Promise.reject(new Error("boom"));
      return Promise.resolve({ ...ISSUE, revision: 4 });
    },
  });
  await expect(refresher.cycle()).rejects.toThrow("boom");
  await refresher.cycle();
  await refresher.cycle();
  await expect(refresher.cycle()).rejects.toThrow("boom");
  expect(asked).toEqual([hot, healthyA, healthyB, hot]);
});

test("a hottest row returning an invalid result does not starve other due rows and is retried when alone", async () => {
  const hot = '{"id":"forge-1"}';
  const healthyA = '{"id":"forge-2"}';
  const healthyB = '{"id":"forge-3"}';
  const dueAt = NOW - CLOUD_REPLY_REFRESH_AFTER_MS;
  const cache = memoryCache([
    row({ input: hot, fetchedAt: dueAt, readAt: NOW }),
    row({ input: healthyA, fetchedAt: dueAt, readAt: NOW - 1 }),
    row({ input: healthyB, fetchedAt: dueAt, readAt: NOW - 2 }),
  ]);
  const asked: string[] = [];
  const refresher = createCloudReplyRefresher({
    cache,
    now: () => NOW,
    wait: () => Promise.resolve(),
    fetch: (target) => {
      asked.push(target.input);
      if (target.input === hot) return Promise.resolve({ bad: true });
      return Promise.resolve({ ...ISSUE, revision: 4 });
    },
  });
  await refresher.cycle();
  await refresher.cycle();
  await refresher.cycle();
  await refresher.cycle();
  expect(asked).toEqual([hot, healthyA, healthyB, hot]);
});

test("a hottest row that keeps failing does not block a row that failed once", async () => {
  const hot = '{"id":"forge-1"}';
  const recovering = '{"id":"forge-2"}';
  const dueAt = NOW - CLOUD_REPLY_REFRESH_AFTER_MS;
  const cache = memoryCache([
    row({ input: hot, fetchedAt: dueAt, readAt: NOW }),
    row({ input: recovering, fetchedAt: dueAt, readAt: NOW - 1 }),
  ]);
  const asked: string[] = [];
  let outage = true;
  const refresher = createCloudReplyRefresher({
    cache,
    now: () => NOW,
    wait: () => Promise.resolve(),
    fetch: (target) => {
      asked.push(target.input);
      if (outage || target.input === hot)
        return Promise.reject(new Error("boom"));
      return Promise.resolve({ ...ISSUE, revision: 4 });
    },
  });
  await expect(refresher.cycle()).rejects.toThrow("boom");
  await expect(refresher.cycle()).rejects.toThrow("boom");
  outage = false;
  await expect(refresher.cycle()).rejects.toThrow("boom");
  await refresher.cycle();
  expect(asked).toEqual([hot, recovering, hot, recovering]);
  expect(cache.rows.get(keyOf("issue.show", recovering))?.fetchedAt).toBe(NOW);
});

test("a fatal error still ends run immediately", async () => {
  const cache = memoryCache([row()]);
  const fatal = new Error("auth revoked");
  let waited = 0;
  const refresher = createCloudReplyRefresher({
    cache,
    now: () => NOW + CLOUD_REPLY_REFRESH_AFTER_MS,
    wait: () => {
      waited += 1;
      return Promise.resolve();
    },
    fatal: (error) => error === fatal,
    fetch: () => Promise.reject(fatal),
  });
  await expect(refresher.run()).rejects.toBe(fatal);
  expect(waited).toBe(0);
});

async function liveFixture(...rows: ReplyCacheRow[]) {
  const cache = memoryCache(rows);
  const state = {
    time: NOW,
    asked: [] as string[],
    answer: () => Promise.resolve(),
  };
  const refresher = createCloudReplyRefresher({
    cache,
    now: () => state.time,
    wait: () => Promise.resolve(),
    fetch: async (target) => {
      state.asked.push(keyOf(target.op, target.input));
      await state.answer();
      return target.op === "issue.show"
        ? ISSUE
        : { items: [ISSUE], truncated: false };
    },
  });
  const pass = async (ms: number) => {
    for (let gone = 0; gone < ms; gone += CLOUD_REPLY_REFRESH_CYCLE_MS) {
      state.time += CLOUD_REPLY_REFRESH_CYCLE_MS;
      for (const stored of cache.rows.values()) stored.readAt = state.time;
      await refresher.cycle().catch(() => undefined);
    }
  };
  const oldest = () =>
    state.time -
    Math.min(...[...cache.rows.values()].map((stored) => stored.fetchedAt));
  refresher.live(true);
  await pass(4_000);
  expect(state.asked.toSorted()).toEqual([...cache.rows.keys()].toSorted());
  state.asked.length = 0;
  return { cache, state, refresher, pass, oldest };
}

test("a push while live refetches the named issue and the lists and leaves other rows confirmed", async () => {
  const other = '{"id":"forge-2"}';
  const f = await liveFixture(
    row(),
    row({ input: other }),
    row({ op: "issue.list", input: "{}" }),
  );
  await f.pass(3_000);
  expect(f.state.asked).toEqual([]);
  f.refresher.changed(["forge-1"]);
  await f.pass(3_000);
  expect(f.state.asked.toSorted()).toEqual([
    keyOf("issue.list", "{}"),
    keyOf("issue.show", INPUT),
  ]);
  expect(f.oldest()).toBeLessThan(CLOUD_REPLY_FRESH_MS);
  f.state.asked.length = 0;
  f.refresher.changed();
  await f.pass(3_000);
  expect(f.state.asked).toHaveLength(3);
});

test("a push that lands while its row is being fetched causes one more fetch", async () => {
  const f = await liveFixture(row());
  const gate = Promise.withResolvers<void>();
  f.state.answer = () => gate.promise;
  f.refresher.changed(["forge-1"]);
  const fetching = f.pass(CLOUD_REPLY_REFRESH_AFTER_MS);
  await flush();
  expect(f.state.asked).toHaveLength(1);
  f.refresher.changed(["forge-1"]);
  gate.resolve();
  await fetching;
  await f.pass(4_000);
  expect(f.state.asked).toHaveLength(2);
});

test("a hot row gets one safety fetch a minute while live", async () => {
  const f = await liveFixture(row());
  await f.pass(55_000);
  expect(f.state.asked).toEqual([]);
  await f.pass(6_000);
  expect(f.state.asked).toHaveLength(1);
});

test("no stamp is ever ahead of the last live moment, so a drop or a crash leaves a row fresh for under 2 s", async () => {
  const f = await liveFixture(row());
  const dropped = f.state.time;
  expect(f.oldest()).toBeGreaterThanOrEqual(0);
  f.refresher.live(false);
  f.state.answer = () => Promise.reject(new Error("cloud down"));
  await f.pass(CLOUD_REPLY_FRESH_MS);
  expect(f.state.asked.length).toBeGreaterThan(1);
  expect(f.cache.rows.get(keyOf("issue.show", INPUT))!.fetchedAt).toBeLessThan(
    dropped + 1,
  );
  expect(f.oldest()).toBeGreaterThanOrEqual(CLOUD_REPLY_FRESH_MS);
});

test("an expired or locally invalidated row is fetched while live, never confirmed", async () => {
  const f = await liveFixture(row());
  f.state.time += CLOUD_REPLY_FRESH_MS;
  await f.pass(CLOUD_REPLY_REFRESH_CYCLE_MS);
  expect(f.state.asked).toHaveLength(1);
  f.cache.invalidate(["issue.show"]);
  await f.pass(CLOUD_REPLY_REFRESH_CYCLE_MS);
  expect(f.state.asked).toHaveLength(2);
});
