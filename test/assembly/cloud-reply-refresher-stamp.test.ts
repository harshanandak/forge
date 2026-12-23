import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import {
  credentialStore,
  openCloudFiles,
  type CredentialEntry,
} from "../../src/assembly/cloud-profile.ts";
import { CLOUD_REPLY_REFRESH_AFTER_MS } from "../../src/assembly/cloud-refresher.ts";
import {
  CLOUD_REPLY_REFRESH_ENV,
  CLOUD_REPLY_REFRESH_RESPAWN_MS,
  CLOUD_REPLY_REFRESH_SPAWN_META,
  startCloudReplyRefresher,
} from "../../src/assembly/cloud-refresher-launch.ts";
import { runCloudReplyRefresherProcess } from "../../src/assembly/cloud-refresher-process.ts";
import { cloudReplyCacheSecurity } from "../../src/assembly/cloud-replica.ts";
import {
  openReplyCache,
  replyCachePath,
} from "../../src/adapters/store-sqlite/reply-cache.ts";
import type { ProcessHandoffPort } from "../../src/ports/process-handoff.ts";
import type { ReplyCache, ReplyCacheKey } from "../../src/ports/reply-cache.ts";
import type { SyncSocketFactoryPort } from "../../src/ports/sync-socket.ts";
import * as fx from "./cloud-fixture.ts";

setDefaultTimeout(30_000);

const NOW = Date.UTC(2026, 10, 11);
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

const flush = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

const configEnv2 = (s: fx.Sandbox, keys: readonly ReplyCacheKey[]) => ({
  [CLOUD_REPLY_REFRESH_ENV]: JSON.stringify({
    schema: 2,
    origin: fx.ORIGIN,
    home: s.home,
    device: "dev-1",
    projects: keys.map(({ identity, project }) => ({ identity, project })),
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

function fakeSockets(): SyncSocketFactoryPort {
  return {
    open() {
      return {
        readyState: 0,
        send() {},
        close() {},
      };
    },
  };
}

function fakeHandoff(): {
  handoff: ProcessHandoffPort;
  count: () => number;
} {
  let starts = 0;
  return {
    handoff: {
      start: () => {
        starts += 1;
        return Promise.resolve();
      },
    },
    count: () => starts,
  };
}

function cacheSession(cache: ReplyCache) {
  return {
    readMeta: (name: string) => cache.readMeta(name),
    writeMeta: (name: string, value: number) => {
      cache.writeMeta(name, value);
      return true;
    },
  };
}

function virtualClock(start: number, onTick: (at: number) => void = () => {}) {
  let time = start;
  let pumping = false;
  const waiters: { at: number; resolve: () => void }[] = [];
  const pump = async (): Promise<void> => {
    await flush();
    for (;;) {
      waiters.sort((left, right) => left.at - right.at);
      const next = waiters.shift();
      if (next === undefined) break;
      time = Math.max(time, next.at);
      next.resolve();
      await flush();
      onTick(time);
    }
    pumping = false;
  };
  return {
    now: () => time,
    wait: (ms: number): Promise<void> =>
      new Promise<void>((resolve) => {
        waiters.push({ at: time + ms, resolve });
        if (pumping) return;
        pumping = true;
        void pump();
      }),
  };
}

async function seeded(
  s: fx.Sandbox,
  readAt: number,
  key: ReplyCacheKey = KEY,
  credential: Partial<CredentialEntry> = {},
): Promise<ReplyCache> {
  await credentialStore(openCloudFiles(s.home)).save(
    fx.entry(NOW, {
      identity: key.identity,
      project: key.project,
      ...credential,
    }),
  );
  const cache = await openReplyCache(s.home, key, cloudReplyCacheSecurity());
  if (cache === undefined) throw new Error("reply cache did not open");
  cache.write(
    "issue.show",
    INPUT,
    JSON.stringify(ISSUE),
    NOW,
    readAt,
    cache.invalidations(),
  );
  return cache;
}

function launcherFor(s: fx.Sandbox) {
  const starts = fakeHandoff();
  return {
    count: starts.count,
    launch: (
      cache: ReplyCache,
      at: number,
      key: ReplyCacheKey = KEY,
      projects: readonly ReplyCacheKey[] = [KEY],
    ) =>
      startCloudReplyRefresher({
        key,
        projects,
        home: s.home,
        device: "dev-1",
        cwd: s.root,
        env: {},
        session: cacheSession(cache),
        handoff: starts.handoff,
        now: () => at,
      }),
  };
}

const serve = (
  s: fx.Sandbox,
  clock: ReturnType<typeof virtualClock>,
  net: ReturnType<typeof fx.network>,
) =>
  runCloudReplyRefresherProcess(configEnv2(s, [KEY]), {
    now: clock.now,
    wait: clock.wait,
    fetch: net.fetch,
    socketFactory: fakeSockets(),
  });

test("cached reads for over 30 s start nothing while a refresher is serving the project", async () => {
  const s = fx.sandbox();
  const cache = await seeded(s, NOW);
  try {
    const { launch, count } = launcherFor(s);
    const attempts: { at: number; started: boolean }[] = [];
    const clock = virtualClock(NOW, (at) => {
      if (at > NOW + 40_000) return;
      cache.read("issue.show", INPUT, at);
      if (at >= NOW + CLOUD_REPLY_REFRESH_RESPAWN_MS)
        attempts.push({ at, started: launch(cache, at) });
    });
    expect(launch(cache, NOW)).toBe(true);
    const net = fx.network(() => answer());
    expect(await serve(s, clock, net)).toBe("idle");
    expect(attempts.at(-1)!.at).toBeGreaterThan(NOW + 30_000);
    expect(attempts.filter(({ started }) => started)).toEqual([]);
    expect(count()).toBe(1);
  } finally {
    cache.close();
    s.close();
  }
});

test("the next read after an idle stop starts exactly one refresher", async () => {
  const s = fx.sandbox();
  const cache = await seeded(s, NOW);
  try {
    const { launch, count } = launcherFor(s);
    const clock = virtualClock(NOW);
    expect(launch(cache, NOW)).toBe(true);
    const net = fx.network(() => answer());
    expect(await serve(s, clock, net)).toBe("idle");
    expect(cache.readMeta(CLOUD_REPLY_REFRESH_SPAWN_META)).toBe(0);
    expect(launch(cache, clock.now())).toBe(true);
    expect(launch(cache, clock.now())).toBe(false);
    expect(count()).toBe(2);
  } finally {
    cache.close();
    s.close();
  }
});

test("a refused credential keeps the stamp so failing refreshers stay throttled", async () => {
  const s = fx.sandbox();
  const readAt = NOW + CLOUD_REPLY_REFRESH_AFTER_MS;
  const cache = await seeded(s, readAt);
  try {
    const clock = virtualClock(readAt);
    expect(launcherFor(s).launch(cache, readAt)).toBe(true);
    const net = fx.network(() =>
      fx.json(
        {
          ok: false,
          status: "FAIL",
          error: { code: "AUTH_REVOKED", message: "revoked" },
          warnings: [],
        },
        401,
      ),
    );
    expect(await serve(s, clock, net)).toBe("credentials");
    expect(
      cache.readMeta(CLOUD_REPLY_REFRESH_SPAWN_META),
    ).toBeGreaterThanOrEqual(readAt);
  } finally {
    cache.close();
    s.close();
  }
});

test("a stamp left by a crash blocks a start for 10 s and then allows one", async () => {
  const s = fx.sandbox();
  const cache = await seeded(s, NOW);
  try {
    cache.writeMeta(CLOUD_REPLY_REFRESH_SPAWN_META, NOW);
    const { launch, count } = launcherFor(s);
    const expiry = NOW + CLOUD_REPLY_REFRESH_RESPAWN_MS;
    expect(launch(cache, expiry - 1)).toBe(false);
    expect(count()).toBe(0);
    expect(launch(cache, expiry)).toBe(true);
    expect(count()).toBe(1);
  } finally {
    cache.close();
    s.close();
  }
});

test("a bound project that is not served yet can still start a refresher", async () => {
  const s = fx.sandbox();
  const cacheA = await seeded(s, NOW);
  const cacheB = await seeded(s, 0, KEY_B);
  try {
    const { launch, count } = launcherFor(s);
    const both = [KEY, KEY_B];
    const attempts: boolean[] = [];
    const clock = virtualClock(NOW, (at) => {
      if (at < NOW + 12_000 || attempts.length > 0) return;
      attempts.push(
        launch(cacheA, at, KEY, both),
        launch(cacheB, at, KEY_B, both),
      );
    });
    expect(launch(cacheA, NOW, KEY, both)).toBe(true);
    const net = fx.network(() => answer());
    expect(await serve(s, clock, net)).toBe("idle");
    expect(attempts).toEqual([false, true]);
    expect(count()).toBe(2);
  } finally {
    cacheA.close();
    cacheB.close();
    s.close();
  }
});

test("a refused stamp write leaves the refresher running", async () => {
  const s = fx.sandbox();
  const readAt = NOW + CLOUD_REPLY_REFRESH_AFTER_MS;
  const cache = await seeded(s, readAt);
  cache.close();
  const db = new Database(replyCachePath(s.home, KEY));
  try {
    for (const event of ["INSERT", "UPDATE"])
      db.exec(
        `CREATE TRIGGER block_stamp_${event} BEFORE ${event} ON meta WHEN NEW.name = '${CLOUD_REPLY_REFRESH_SPAWN_META}' BEGIN SELECT RAISE(ABORT, 'stamp refused'); END;`,
      );
  } finally {
    db.close();
  }
  try {
    const net = fx.network(() => answer());
    expect(await serve(s, virtualClock(readAt), net)).toBe("idle");
    expect(net.calls.length).toBeGreaterThanOrEqual(1);
  } finally {
    s.close();
  }
});
