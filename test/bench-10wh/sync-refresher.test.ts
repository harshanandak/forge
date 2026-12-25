import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { cpus, platform, arch } from "node:os";
import { join } from "node:path";
import { openReplyCache } from "../../src/adapters/store-sqlite/reply-cache.ts";
import {
  createCloudReplyRefresher,
  CLOUD_REPLY_REFRESH_CYCLE_MS,
  CLOUD_REPLY_REFRESH_IDLE_MS,
} from "../../src/assembly/cloud-refresher.ts";
import { replyCacheSession } from "../../src/assembly/cloud-replica.ts";
import { createSyncSocketHub } from "../../src/assembly/sync-socket-client.ts";
import type {
  SyncSocketClose,
  SyncSocketFactoryPort,
} from "../../src/ports/sync-socket.ts";

function stats(values: readonly number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const at = (p: number) => sorted[Math.min(n - 1, Math.floor(p * n))] ?? 0;
  return {
    samples: n,
    min: Number(at(0).toFixed(3)),
    median: Number(at(0.5).toFixed(3)),
    p95: Number(at(0.95).toFixed(3)),
    mean: Number((sorted.reduce((a, b) => a + b, 0) / n).toFixed(3)),
  };
}

function makeIssue(i: number) {
  return {
    id: `work-${i}`,
    title: `Issue ${i}: optimize sync cache and reconnect behavior`,
    status: i % 5 === 0 ? "closed" : "open",
    kind: "task",
    labels: ["perf", "sync"],
    dependsOn: i > 1 ? [`work-${i - 1}`] : [],
    body: `Issue ${i} body with context, acceptance criteria, and linked references.`,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    revision: 1,
  };
}

function makeListOutput(count: number) {
  const items = [];
  for (let i = 1; i <= count; i++) items.push(makeIssue(i));
  return { items };
}

function envMeta() {
  const cpuList = cpus();
  return {
    cpu: cpuList[0]?.model ?? "unknown",
    cores: cpuList.length,
    platform: `${platform()}-${arch()}`,
    node: process.versions.node,
    bun: process.versions.bun ?? null,
  };
}

test("sync-refresher: cache invalidation txns, idle wakeups, reconnect duplicate work, 20 vs 5000", async () => {
  const home = mkdtempSync(join(tmpdir(), "forge-bench-sync-"));
  const key = {
    origin: "https://cloud.example",
    identity: "00000000-0000-4000-8000-000000000001",
    project: "bench-proj",
  };
  try {
    const cache = await openReplyCache(home, key, undefined, true);
    expect(cache).toBeDefined();
    if (!cache) return;

    const list20 = makeListOutput(20);
    const list20Json = JSON.stringify(list20);
    const list5000 = makeListOutput(5000);
    const list5000Json = JSON.stringify(list5000);

    const inv = cache.invalidations();
    const baseTime = 1_700_000_000_000;
    cache.write("issue.list", '{"limit":20}', list20Json, baseTime, baseTime, inv);
    cache.write(
      "issue.list",
      '{"limit":5000}',
      list5000Json,
      baseTime,
      baseTime,
      inv,
    );

    const read20Times: number[] = [];
    const read5000Times: number[] = [];
    for (let i = 0; i < 30; i++) {
      const t0 = performance.now();
      const r20 = cache.read("issue.list", '{"limit":20}', baseTime + i * 10);
      if (r20) JSON.parse(r20.result);
      read20Times.push(performance.now() - t0);

      const t1 = performance.now();
      const r5000 = cache.read(
        "issue.list",
        '{"limit":5000}',
        baseTime + i * 10,
      );
      if (r5000) JSON.parse(r5000.result);
      read5000Times.push(performance.now() - t1);
    }

    const session = await replyCacheSession(home, key, undefined, false, () => {});
    const invalidationSingleTimes: number[] = [];
    const invalidationSessionTimes: number[] = [];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      cache.invalidate([
        "issue.list",
        "issue.ready",
        "issue.blocked",
        "issue.show",
      ]);
      invalidationSingleTimes.push(performance.now() - t0);

      const t1 = performance.now();
      session.invalidate();
      invalidationSessionTimes.push(performance.now() - t1);
    }
    session.close();
    cache.close();

    const cache2 = await openReplyCache(home, key, undefined, true);
    if (!cache2) return;
    let hotCalls = 0;
    let lastReadCalls = 0;
    let confirmCalls = 0;
    let writeCalls = 0;
    let fetchCalls = 0;
    const origHot = cache2.hot.bind(cache2);
    const origLastRead = cache2.lastRead.bind(cache2);
    const origConfirm = cache2.confirm.bind(cache2);
    const origWrite = cache2.write.bind(cache2);
    const instrumentedCache = {
      hot(since: number, limit: number, ops: readonly string[]) {
        hotCalls += 1;
        return origHot(since, limit, ops);
      },
      lastRead() {
        lastReadCalls += 1;
        return origLastRead();
      },
      confirm(op: string, input: string, fetchedAt: number, confirmedAt: number) {
        confirmCalls += 1;
        return origConfirm(op, input, fetchedAt, confirmedAt);
      },
      write(
        op: string,
        input: string,
        result: string,
        fetchedAt: number,
        readAt: number,
        invalidations: number,
      ) {
        writeCalls += 1;
        return origWrite(op, input, result, fetchedAt, readAt, invalidations);
      },
      invalidations: () => cache2.invalidations(),
    };

    const rssStart = process.memoryUsage().rss;
    let simNow = baseTime;
    const refresherIdle = createCloudReplyRefresher({
      cache: instrumentedCache,
      now: () => simNow,
      wait: async (ms) => {
        simNow += ms;
      },
      fetch: async () => {
        fetchCalls += 1;
        return list20;
      },
    });
    origWrite(
      "issue.list",
      '{"limit":20}',
      list20Json,
      simNow,
      simNow,
      cache2.invalidations(),
    );
    refresherIdle.live(true);
    await refresherIdle.run();
    const idleLiveStats = {
      simulatedElapsedMs: simNow - baseTime,
      cycleMs: CLOUD_REPLY_REFRESH_CYCLE_MS,
      idleLimitMs: CLOUD_REPLY_REFRESH_IDLE_MS,
      lastReadCalls,
      hotCalls,
      confirmCalls,
      writeCalls,
      fetchCalls,
    };

    hotCalls = 0;
    lastReadCalls = 0;
    confirmCalls = 0;
    writeCalls = 0;
    fetchCalls = 0;
    const baseTime2 = simNow + 60_000;
    simNow = baseTime2;
    origWrite(
      "issue.list",
      '{"limit":20}',
      list20Json,
      simNow,
      simNow,
      cache2.invalidations(),
    );
    const refresherDisconnected = createCloudReplyRefresher({
      cache: instrumentedCache,
      now: () => simNow,
      wait: async (ms) => {
        simNow += ms;
      },
      fetch: async () => {
        fetchCalls += 1;
        return list20;
      },
    });
    refresherDisconnected.live(false);
    await refresherDisconnected.run();
    const idleDisconnectedStats = {
      simulatedElapsedMs: simNow - baseTime2,
      cycleMs: CLOUD_REPLY_REFRESH_CYCLE_MS,
      idleLimitMs: CLOUD_REPLY_REFRESH_IDLE_MS,
      lastReadCalls,
      hotCalls,
      confirmCalls,
      writeCalls,
      fetchCalls,
    };
    const rssEnd = process.memoryUsage().rss;
    cache2.close();

    let openCount = 0;
    let sentFrames: string[] = [];
    let currentEvents:
      | {
          open: () => void;
          frame: (data: unknown) => void;
          close: (close: SyncSocketClose) => void;
        }
      | undefined;
    const fakeTimers: Array<{ cb: () => void; delay: number; cancelled: boolean }> =
      [];
    const factory: SyncSocketFactoryPort = {
      open(input) {
        openCount += 1;
        currentEvents = input.events;
        return {
          readyState: 1,
          send(data) {
            sentFrames.push(data);
          },
          close() {},
        };
      },
    };
    let changedEvents = 0;
    let resyncEvents = 0;
    let wsNow = 1000;
    const hub = createSyncSocketHub({
      socketFactory: factory,
      clock: { now: () => wsNow },
      timers: {
        set(cb, delay) {
          const entry = { cb, delay, cancelled: false };
          fakeTimers.push(entry);
          return {
            cancel() {
              entry.cancelled = true;
            },
          };
        },
      },
      backoff: { random: () => 0.5 },
    });
    const sub = hub.acquire({
      origin: "https://cloud.example",
      project: "bench-proj",
      credential: () => "fct_token",
      selected: () => true,
      hello: () => ({ epoch: "e1", head: 10 }),
      onChanged: () => {
        changedEvents += 1;
      },
      onResync: () => {
        resyncEvents += 1;
      },
      onLive: () => {},
      reselect: () => {},
      onStop: () => {},
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    const events1 = currentEvents;
    events1?.open();
    events1?.frame(
      JSON.stringify({
        type: "ok",
        epoch: "e1",
        head: 10,
        reply: "hello",
        last: true,
      }),
    );
    events1?.frame(
      JSON.stringify({
        type: "changed",
        epoch: "e1",
        head: 11,
        issues: ["work-1"],
      }),
    );
    const backoffDelays: number[] = [];
    for (let i = 0; i < 6; i++) {
      wsNow += 500;
      currentEvents?.close({ code: 1006, reason: "" });
      const pendingTimer = fakeTimers.find((t) => !t.cancelled && t.delay !== 10_000);
      if (pendingTimer) {
        backoffDelays.push(pendingTimer.delay);
        pendingTimer.cancelled = true;
        pendingTimer.cb();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        currentEvents?.open();
      }
    }
    sub.dispose();

    console.log(
      "BENCH " +
        JSON.stringify({
          suite: "sync-refresher",
          meta: envMeta(),
          cacheSizes: {
            list20Bytes: Buffer.byteLength(list20Json),
            list5000Bytes: Buffer.byteLength(list5000Json),
          },
          cacheReadPlusParseMs: {
            issues20: stats(read20Times),
            issues5000: stats(read5000Times),
          },
          invalidationMs: {
            singleTxn4Ops: stats(invalidationSingleTimes),
            sessionInvalidate4Txns: stats(invalidationSessionTimes),
          },
          idleRefresherLive: idleLiveStats,
          idleRefresherDisconnected: idleDisconnectedStats,
          rssBytes: { start: rssStart, end: rssEnd, delta: rssEnd - rssStart },
          syncSocketReconnect: {
            openCount,
            helloFramesSent: sentFrames.filter((f) => f.includes('"hello"'))
              .length,
            changedEvents,
            resyncEvents,
            backoffDelaysMs: backoffDelays,
          },
        }),
    );

    expect(idleLiveStats.fetchCalls).toBe(0);
    expect(idleDisconnectedStats.fetchCalls).toBeGreaterThan(0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
