import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
  afterEach,
  expect,
  mock,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import * as replyCaches from "../../src/adapters/store-sqlite/reply-cache.ts";
import * as credentialStores from "../../src/assembly/cloud-credential-store.ts";
import {
  credentialStore,
  openCloudFiles,
} from "../../src/assembly/cloud-profile.ts";
import {
  CLOUD_REPLY_REFRESH_ENV,
  CLOUD_REPLY_REFRESH_RESPAWN_MS,
  CLOUD_REPLY_REFRESH_SPAWN_META,
} from "../../src/assembly/cloud-refresher-launch.ts";
import { runCloudReplyRefresherProcess } from "../../src/assembly/cloud-refresher-process.ts";
import {
  CLOUD_REPLY_REFRESH_AFTER_MS,
  CLOUD_REPLY_REFRESH_CYCLE_MS,
  CLOUD_REPLY_REFRESH_IDLE_MS,
  createCloudReplyRefresher,
} from "../../src/assembly/cloud-refresher.ts";
import { cloudReplyCacheSecurity } from "../../src/assembly/cloud-replica.ts";
import { CLOUD_REPLY_FRESH_MS } from "../../src/assembly/cloud-reply-reads.ts";
import type { ReplyCache, ReplyCacheKey } from "../../src/ports/reply-cache.ts";
import * as fx from "./cloud-fixture.ts";

setDefaultTimeout(30_000);
afterEach(() => {
  mock.restore();
});

const NOW = Date.UTC(2026, 10, 11);
const PERIOD_MS = 120_000;
const FIXED_CADENCE_WAKES = PERIOD_MS / CLOUD_REPLY_REFRESH_CYCLE_MS;
const OP = "issue.show";
const INPUT = '{"id":"forge-1"}';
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
const KEY: ReplyCacheKey = {
  origin: fx.ORIGIN,
  identity: fx.PROJECT_ID,
  project: fx.PROJECT,
};
const KEY_B: ReplyCacheKey = {
  origin: fx.ORIGIN,
  identity: fx.OTHER_PROJECT_ID,
  project: "proj2",
};

function simulatedTime() {
  let time = NOW;
  let timers: { at: number; run: () => void }[] = [];
  const settle = async () => {
    for (let turn = 0; turn < 8; turn += 1)
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
  };
  const at = (when: number, run: () => void) => {
    const timer = { at: when, run };
    timers.push(timer);
    return () => {
      timers = timers.filter((other) => other !== timer);
    };
  };
  return {
    now: () => time,
    pending: () => timers.length,
    settle,
    at: (offset: number, run: () => void) => void at(NOW + offset, run),
    wait: (ms: number, signal?: AbortSignal) =>
      new Promise<void>((resolve) => {
        const cancel = at(time + ms, resolve);
        signal?.addEventListener("abort", cancel, { once: true });
      }),
    async runUntil(offset: number) {
      await settle();
      for (;;) {
        const next = timers.toSorted((a, b) => a.at - b.at)[0];
        if (next === undefined || next.at > NOW + offset) break;
        timers = timers.filter((other) => other !== next);
        time = Math.max(time, next.at);
        next.run();
        await settle();
      }
      time = Math.max(time, NOW + offset);
    },
  };
}

function engine(live = true) {
  const clock = simulatedTime();
  const row = {
    op: OP,
    input: INPUT,
    result: JSON.stringify(ISSUE),
    fetchedAt: NOW,
    readAt: NOW,
  };
  const cycles: number[] = [];
  const fetches: number[] = [];
  const refresher = createCloudReplyRefresher({
    now: clock.now,
    wait: clock.wait,
    fetch: () => {
      fetches.push(clock.now() - NOW);
      return Promise.resolve(ISSUE);
    },
    cache: {
      hot: (since) => {
        cycles.push(clock.now() - NOW);
        return row.readAt >= since ? [{ ...row }] : [];
      },
      write: (_op, _input, _result, fetchedAt) => {
        row.fetchedAt = fetchedAt;
        return true;
      },
      confirm: (_op, _input, fetchedAt, at) => {
        if (row.fetchedAt !== fetchedAt) return false;
        row.fetchedAt = at;
        return true;
      },
      invalidations: () => 1,
      lastRead: () => row.readAt,
    },
  });
  refresher.live(live);
  let ended = false;
  const running = refresher.run().then(() => {
    ended = true;
  });
  const finish = async () => {
    refresher.stop();
    await clock.runUntil(clock.now() - NOW + CLOUD_REPLY_REFRESH_AFTER_MS);
    await running;
  };
  return {
    clock,
    row,
    cycles,
    fetches,
    refresher,
    finish,
    ended: () => ended,
    age: () => clock.now() - row.fetchedAt,
  };
}

const gaps = (times: readonly number[]) =>
  times.slice(1).map((time, index) => time - times[index]!);

test("a push during a long idle wait starts a cycle within the short cadence", async () => {
  const f = engine();
  await f.clock.runUntil(10_000);
  const before = f.cycles.at(-1)!;
  f.clock.at(before + 1_100, () => f.refresher.changed(["forge-1"]));
  await f.clock.runUntil(before + 1_100 + CLOUD_REPLY_REFRESH_CYCLE_MS);
  const [first, second] = f.cycles.filter((time) => time > before);
  expect(first! - before).toBe(CLOUD_REPLY_REFRESH_AFTER_MS);
  expect(second! - before).toBe(1_100 + CLOUD_REPLY_REFRESH_CYCLE_MS);
  await f.finish();
});

test("a burst of pushes during idle never cycles faster than the short cadence", async () => {
  const f = engine();
  await f.clock.runUntil(5_000);
  for (let offset = 5_010; offset < 7_000; offset += 10)
    f.clock.at(offset, () => f.refresher.changed(["forge-1"]));
  await f.clock.runUntil(7_000);
  expect(Math.min(...gaps(f.cycles))).toBeGreaterThanOrEqual(
    CLOUD_REPLY_REFRESH_CYCLE_MS,
  );
  await f.finish();
});

test("losing the socket during a long wait returns to the short cadence at once", async () => {
  const f = engine();
  await f.clock.runUntil(10_000);
  const quiet = f.cycles.at(-1)!;
  expect(Math.max(...gaps(f.cycles))).toBe(CLOUD_REPLY_REFRESH_AFTER_MS);
  const dropped = 10_100;
  f.clock.at(dropped, () => {
    f.refresher.live(false);
    f.row.readAt = f.clock.now();
  });
  await f.clock.runUntil(dropped + 2_000);
  const after = f.cycles.filter((time) => time > quiet);
  expect(after[0]).toBe(dropped + CLOUD_REPLY_REFRESH_CYCLE_MS);
  expect(new Set(gaps(after))).toEqual(new Set([CLOUD_REPLY_REFRESH_CYCLE_MS]));
  expect(f.fetches.length).toBeGreaterThan(0);
  await f.finish();
});

test("stopping during a long wait ends the loop without time passing and leaves no timer", async () => {
  const f = engine();
  await f.clock.runUntil(10_100);
  expect(f.clock.pending()).toBe(1);
  expect(f.cycles.length).toBeLessThan(
    10_000 / CLOUD_REPLY_REFRESH_CYCLE_MS / 2,
  );
  f.refresher.stop();
  await f.clock.settle();
  expect(f.ended()).toBe(true);
  expect(f.clock.pending()).toBe(0);
});

test("a row another process writes at any point of a long wait is confirmed before it expires", async () => {
  for (let into = 1; into < CLOUD_REPLY_REFRESH_AFTER_MS; into += 111) {
    const f = engine();
    await f.clock.runUntil(10_000);
    const written = f.cycles.at(-1)! + into;
    const cycled = f.cycles.length;
    const fetched = f.fetches.length;
    f.clock.at(written, () => {
      f.row.fetchedAt = f.clock.now();
      f.row.readAt = f.clock.now();
    });
    await f.clock.runUntil(written + CLOUD_REPLY_FRESH_MS - 1);
    expect(f.fetches).toHaveLength(fetched);
    expect(f.age()).toBeLessThan(CLOUD_REPLY_REFRESH_AFTER_MS);
    expect(f.cycles.length - cycled).toBeLessThanOrEqual(4);
    await f.finish();
  }
});

test("a row read again just after it cooled is confirmed before it expires", async () => {
  const f = engine();
  await f.clock.runUntil(2_400);
  const confirmed = f.row.fetchedAt - NOW;
  const fetched = f.fetches.length;
  f.clock.at(confirmed + 1_600, () => {
    f.row.readAt = f.clock.now();
  });
  await f.clock.runUntil(confirmed + CLOUD_REPLY_FRESH_MS - 1);
  expect(f.age()).toBeLessThan(CLOUD_REPLY_REFRESH_AFTER_MS);
  expect(f.fetches).toHaveLength(fetched);
  await f.finish();
});

test("a row read between its last look and its expiry is refetched as it expires", async () => {
  const f = engine();
  await f.clock.runUntil(2_400);
  const confirmed = f.row.fetchedAt - NOW;
  expect(confirmed).toBe(2_000);
  f.clock.at(3_800, () => {
    f.row.readAt = f.clock.now();
  });
  await f.clock.runUntil(4_100);
  expect(f.cycles).toContain(3_750);
  expect(f.fetches.at(-1)).toBe(confirmed + CLOUD_REPLY_FRESH_MS);
  expect(f.age()).toBeLessThan(CLOUD_REPLY_FRESH_MS);
  await f.finish();
});

test("the idle exit still comes 30 s after the last read", async () => {
  const f = engine();
  f.clock.at(4_300, () => {
    f.row.readAt = f.clock.now();
  });
  await f.clock.runUntil(4_300 + CLOUD_REPLY_REFRESH_IDLE_MS - 1);
  expect(f.ended()).toBe(false);
  await f.clock.runUntil(
    4_300 + CLOUD_REPLY_REFRESH_IDLE_MS + CLOUD_REPLY_REFRESH_CYCLE_MS,
  );
  expect(f.ended()).toBe(true);
});

async function daemon(
  bound: readonly ReplyCacheKey[],
  options: { connectAt?: number } = {},
) {
  const s = fx.sandbox();
  if (process.platform !== "win32") chmodSync(s.home, 0o700);
  const clock = simulatedTime();
  const counts = { credentialScans: 0, waits: 0 };
  const byProject: Record<string, { lastRead: number; hot: number }> = {};
  const caches = new Map<string, ReplyCache>();
  const sockets: string[] = [];
  const stamps: { at: number; value: number }[] = [];
  const fetches: number[] = [];
  const bind = async (key: ReplyCacheKey) => {
    await credentialStore(openCloudFiles(s.home)).save(
      fx.entry(NOW, { identity: key.identity, project: key.project }),
    );
    caches.set(
      key.project,
      (await replyCaches.openReplyCache(
        s.home,
        key,
        cloudReplyCacheSecurity(),
      ))!,
    );
  };
  for (const key of bound) await bind(key);
  const read = (project: string) => {
    const cache = caches.get(project)!;
    const at = clock.now();
    const entry = cache.read(OP, INPUT, at);
    const fresh =
      entry !== undefined && at - entry.fetchedAt < CLOUD_REPLY_FRESH_MS;
    if (!fresh)
      cache.write(
        OP,
        INPUT,
        JSON.stringify(ISSUE),
        at,
        at,
        cache.invalidations(),
      );
    return fresh;
  };
  read(KEY.project);
  const open = replyCaches.openReplyCache;
  const store = credentialStores.cloudCredentialStore;
  spyOn(replyCaches, "openReplyCache").mockImplementation(async (...args) => {
    const cache = await open(...args);
    if (cache === undefined) return cache;
    const seen = (byProject[args[1].project] = { lastRead: 0, hot: 0 });
    return {
      ...cache,
      lastRead: () => {
        seen.lastRead += 1;
        return cache.lastRead();
      },
      hot: (...query) => {
        seen.hot += 1;
        return cache.hot(...query);
      },
      writeMeta: (name, value) => {
        if (name === CLOUD_REPLY_REFRESH_SPAWN_META)
          stamps.push({ at: clock.now() - NOW, value });
        cache.writeMeta(name, value);
      },
    };
  });
  spyOn(credentialStores, "cloudCredentialStore").mockImplementation(
    (...args) => {
      const credentials = store(...args);
      return {
        ...credentials,
        boundForOrigin: (origin) => {
          counts.credentialScans += 1;
          return credentials.boundForOrigin(origin);
        },
      };
    },
  );
  const net = fx.network(() => {
    fetches.push(clock.now() - NOW);
    return fx.json({
      ok: true,
      op: OP,
      status: "OK",
      result: ISSUE,
      warnings: [],
    });
  });
  const running = runCloudReplyRefresherProcess(
    {
      [CLOUD_REPLY_REFRESH_ENV]: JSON.stringify({
        schema: 2,
        origin: fx.ORIGIN,
        home: s.home,
        device: "dev-1",
        projects: [{ identity: KEY.identity, project: KEY.project }],
      }),
    },
    {
      now: clock.now,
      wait: (ms, signal?: AbortSignal) => {
        counts.waits += 1;
        return clock.wait(ms, signal);
      },
      fetch: net.fetch,
      syncTimers: { set: () => ({ cancel: () => {} }) },
      socketFactory: {
        open: (input) => {
          sockets.push(input.url);
          clock.at(clock.now() - NOW + (options.connectAt ?? 100), () => {
            input.events.open();
            input.events.frame(
              JSON.stringify({
                type: "ok",
                epoch: "sha256:abc",
                head: 8,
                reply: "hello",
                last: true,
              }),
            );
          });
          return { readyState: 1, send() {}, close() {} };
        },
      },
    },
  );
  return {
    home: s.home,
    clock,
    counts,
    byProject,
    sockets,
    stamps,
    fetches,
    bind,
    read,
    async close() {
      await clock.runUntil(
        clock.now() - NOW + CLOUD_REPLY_REFRESH_IDLE_MS + 5_000,
      );
      const result = await running;
      for (const cache of caches.values()) cache.close();
      s.close();
      return result;
    },
  };
}

const report = (name: string, f: Awaited<ReturnType<typeof daemon>>) =>
  console.log(
    `refresher wakes (${name}): ${JSON.stringify({ ...f.counts, ...f.byProject, fetches: f.fetches })}`,
  );

test("two idle minutes on a live socket cost each loop at most a third of the fixed cadence and no repeated fetch", async () => {
  const f = await daemon([KEY, KEY_B]);
  for (let offset = 20_000; offset < PERIOD_MS; offset += 20_000)
    f.clock.at(offset, () => f.read(KEY.project));
  await f.clock.runUntil(PERIOD_MS);
  report("idle, one read per 20 s", f);
  const most = FIXED_CADENCE_WAKES / 3;
  expect(f.counts.credentialScans).toBeLessThanOrEqual(most);
  expect(f.byProject.proj2!.lastRead).toBeLessThanOrEqual(most);
  expect(f.byProject.proj!.lastRead).toBeLessThanOrEqual(most);
  expect(f.byProject.proj!.hot).toBeLessThanOrEqual(most);
  expect(f.fetches).toEqual([1_000]);
  expect(await f.close()).toBe("idle");
});

test("a row read all the time stays fresh with one fetch after connecting and one safety fetch a minute", async () => {
  const f = await daemon([KEY], { connectAt: 1_200 });
  const stale: number[] = [];
  for (let offset = 500; offset < PERIOD_MS; offset += 300)
    f.clock.at(offset, () => {
      if (!f.read(KEY.project)) stale.push(offset);
    });
  await f.clock.runUntil(PERIOD_MS);
  report("read every 300 ms, socket live after 1.2 s", f);
  expect(stale).toEqual([]);
  expect(f.fetches.slice(0, 2)).toEqual([1_000, 2_000]);
  expect(f.fetches).toHaveLength(3);
  expect(f.fetches[2]! - f.fetches[1]!).toBeGreaterThanOrEqual(60_000);
  expect(f.byProject.proj!.hot).toBeLessThanOrEqual(FIXED_CADENCE_WAKES / 3);
  expect(await f.close()).toBe("idle");
});

test("the supervisor notices a new binding, a read on an idle project and a settled project, and stamps on time", async () => {
  const f = await daemon([KEY]);
  for (let offset = 5_000; offset < 60_000; offset += 5_000)
    f.clock.at(offset, () => f.read(KEY.project));
  await f.clock.runUntil(10_100);
  await f.bind(KEY_B);
  await f.clock.runUntil(12_300);
  expect(f.byProject.proj2).toBeDefined();
  expect(f.sockets).toHaveLength(1);
  f.read(KEY_B.project);
  await f.clock.runUntil(12_300 + CLOUD_REPLY_REFRESH_AFTER_MS);
  expect(f.sockets).toHaveLength(2);
  await f.clock.runUntil(12_300 + CLOUD_REPLY_REFRESH_IDLE_MS + 250);
  const settled = f.stamps.filter(({ value }) => value === 0);
  expect(settled).toHaveLength(1);
  await f.clock.runUntil(60_000);
  expect(await f.close()).toBe("idle");
  const own = f.stamps.filter(({ at, value }) => at < 12_000 || value === 0);
  expect(Math.max(...gaps(own.slice(0, 3).map(({ at }) => at)))).toBe(
    CLOUD_REPLY_REFRESH_RESPAWN_MS / 2,
  );
});

const reportState = (
  state: "complete" | "unavailable" | "sign_in_ended" | "unknown",
) => Promise.resolve({ state, sent: 0, blocked: 0, entries: [] });
for (const mode of [
  "missing",
  "empty",
  "blocked",
  "off",
  "disabled",
  "offline",
  "two",
  "ended",
  "alternating",
  "recover",
  "paused",
  "unknown",
]) {
  test(
    "write-only refresher exits without spinning when " + mode,
    async () => {
      const s = fx.sandbox();
      try {
        const { deviceRoot } = s;
        if (["empty", "blocked", "disabled"].includes(mode)) {
          const cache = await replyCaches.openReplyCache(
            { deviceRoot },
            KEY,
            cloudReplyCacheSecurity(),
          );
          cache!.close();
        }
        const files = openCloudFiles({ deviceRoot });
        await credentialStore(files).save(fx.entry(NOW));
        if (mode === "two")
          await credentialStore(files).save(
            fx.entry(NOW, { identity: KEY_B.identity, project: KEY_B.project }),
          );
        if (mode === "alternating")
          await credentialStore(files).save(
            fx.entry(NOW, { identity: KEY_B.identity }),
          );
        if (mode !== "off")
          files.write("settings.json", JSON.stringify({ offlineEdits: "on" }));
        const { openCommandOutbox } =
          await import("../../src/assembly/command-outbox.ts");
        if (mode === "missing") {
          const { pendingMarker } =
            await import("../../src/assembly/command-wake.ts");
          pendingMarker(deviceRoot, KEY).mark();
        } else {
          const box = await openCommandOutbox(deviceRoot);
          try {
            if (mode !== "empty") {
              const ref = box.enqueue(
                {
                  ...KEY,
                  op: "issue.comment",
                  input: { id: "forge-1", body: "saved" },
                  session: { id: "s1", device: "dev-1" },
                  tokenId: fx.entry(NOW).id,
                  epoch: "epoch",
                  savedAt: NOW,
                  requestId: "saved-request",
                  actor: { kind: "agent", id: "agent-1" },
                },
                () => true,
              );
              if (mode === "two")
                box.enqueue(
                  { ...box.get(ref)!, ...KEY_B, requestId: "second" },
                  () => true,
                );
              if (mode === "alternating")
                for (const requestId of ["second", "third"])
                  box.enqueue({ ...box.get(ref)!, requestId }, () => true);
              if (mode === "recover") {
                const { pendingMarker } =
                  await import("../../src/assembly/command-wake.ts");
                pendingMarker(deviceRoot, KEY).clear();
              }
              if (mode === "blocked") box.block(ref, "restored");
            }
          } finally {
            await box.close();
          }
        }
        const edits = await import("../../src/assembly/remote-edits.ts");
        const attempts: number[] = [];
        let time = NOW;
        spyOn(edits, "send").mockImplementation((_deps, _key, outbox) => {
          attempts.push(time - NOW);
          if (mode === "alternating") {
            const n = attempts.length;
            expect(_key.identity).toBe(n === 2 ? KEY_B.identity : KEY.identity);
            outbox.attempt(`Q${n}`, 1, 2);
            outbox.sent(`Q${n}`, "comment-" + n);
            return Promise.resolve({
              state: "complete" as const,
              sent: 1,
              blocked: 0,
              entries: [],
            });
          }
          if (mode === "two" && attempts.length === 1) time += 500;
          if (mode === "unknown") return reportState("unknown" as const);
          if (mode === "paused")
            return reportState("unknown" as const).then((report) => ({
              ...report,
              paused: true,
            }));
          if (mode === "ended") return reportState("sign_in_ended" as const);
          if (mode === "recover" && attempts.length === 2) {
            outbox.attempt("Q1", 1, 2);
            outbox.sent("Q1", "comment-1");
            return reportState("complete" as const);
          }
          return reportState("unavailable" as const);
        });
        const outcome = await runCloudReplyRefresherProcess(
          {
            FORGE_DEVICE_ROOT: deviceRoot,
            FORGE_CLOUD_REPLY_REFRESH_DISABLE: mode === "disabled" ? "1" : "0",
            [CLOUD_REPLY_REFRESH_ENV]: JSON.stringify({
              schema: 2,
              origin: KEY.origin,
              home: s.home,
              device: "dev-1",
              projects: [{ identity: KEY.identity, project: KEY.project }],
            }),
          },
          {
            now: () => time,
            wait: (ms) => {
              time += ms;
              if (time - NOW > 31000) throw new Error("idle timeout");
              return Promise.resolve();
            },
          },
        );
        expect(outcome).toBe("idle");
        if (mode === "missing")
          expect(existsSync(deviceRoot + "/command-outbox.sqlite")).toBe(false);
        if (mode === "alternating") expect(attempts).toEqual([0, 0, 0]);
        else if (mode === "two") expect(attempts).toHaveLength(30);
        else if (mode === "offline" || mode === "unknown") {
          expect(time - NOW).toBe(CLOUD_REPLY_REFRESH_IDLE_MS);
          expect(attempts.length).toBe(15);
        } else
          expect(attempts).toEqual(
            mode === "ended" || mode === "paused"
              ? [0]
              : mode === "recover"
                ? [0, 2000]
                : [],
          );
      } finally {
        s.close();
      }
    },
    30000,
  );
}

for (const later of [false, true])
  test(
    later
      ? "a later comment restarts a settled attempt"
      : "socket recovery wakes a waiting send before its next backoff",
    async () => {
      const edits = await import("../../src/assembly/remote-edits.ts");
      const { openCommandOutbox } =
        await import("../../src/assembly/command-outbox.ts");
      const f = await daemon([KEY], { connectAt: 1500 });
      await f.clock.runUntil(100);
      openCloudFiles(f.home).write(
        "settings.json",
        JSON.stringify({ offlineEdits: "on" }),
      );
      const box = await openCommandOutbox(join(f.home, ".forge"));
      try {
        box.enqueue(
          {
            ...KEY,
            op: "issue.comment",
            input: { id: "forge-1", body: "saved" },
            session: { id: "s1", device: "dev-1" },
            tokenId: fx.entry(NOW).id,
            epoch: "epoch",
            savedAt: NOW,
            requestId: "saved-request",
            actor: { kind: "agent", id: "agent-1" },
          },
          () => true,
        );
      } finally {
        await box.close();
      }
      const attempts: number[] = [];
      spyOn(edits, "send").mockImplementation(() => {
        attempts.push(f.clock.now() - NOW);
        return reportState(
          attempts.length === 1
            ? ("unavailable" as const)
            : ("sign_in_ended" as const),
        );
      });
      await f.clock.runUntil(2200);
      if (later) {
        const next = await openCommandOutbox(join(f.home, ".forge"));
        try {
          next.enqueue({ ...next.get("Q1")!, requestId: "later" }, () => true);
        } finally {
          await next.close();
        }
        await f.clock.runUntil(5000);
      }
      expect(await f.close()).toBe("idle");
      expect(attempts.slice(0, 2)).toEqual([1000, 1500]);
      expect(attempts).toHaveLength(later ? 3 : 2);
    },
    30000,
  );
