import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import {
  credentialStore,
  openCloudFiles,
  type CredentialEntry,
} from "../../src/assembly/cloud-profile.ts";
import {
  CLOUD_REPLY_REFRESH_AFTER_MS,
  CLOUD_REPLY_REFRESH_CYCLE_MS,
  CLOUD_REPLY_REFRESH_IDLE_MS,
} from "../../src/assembly/cloud-refresher.ts";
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
const STAMP_INTERVAL_MS = CLOUD_REPLY_REFRESH_RESPAWN_MS / 2;

const flush = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
};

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

function stepClock(start: number) {
  let time = start;
  const waiters: { at: number; resolve: () => void }[] = [];
  let onWait: (() => void) | undefined;
  return {
    now: () => time,
    wait: (ms: number): Promise<void> =>
      new Promise<void>((resolve) => {
        waiters.push({ at: time + ms, resolve });
        const notify = onWait;
        onWait = undefined;
        notify?.();
      }),
    async waitForWaiter(): Promise<void> {
      if (waiters.length > 0) return;
      await new Promise<void>((resolve) => {
        onWait = resolve;
      });
      await flush();
    },
    async advanceTo(target: number): Promise<void> {
      for (;;) {
        waiters.sort((left, right) => left.at - right.at);
        const next = waiters[0];
        if (next === undefined || next.at > target) break;
        waiters.shift();
        time = Math.max(time, next.at);
        next.resolve();
        await flush();
      }
      time = Math.max(time, target);
      await flush();
    },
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

test("live refresher keeps the spawn stamp fresh so cached reads past 30 s start nothing", async () => {
  const s = fx.sandbox();
  const cache = await seeded(s, NOW, KEY);
  try {
    const clock = stepClock(NOW);
    const launcher = fakeHandoff();
    const net = fx.network(() => answer());
    const launch = () =>
      startCloudReplyRefresher({
        key: KEY,
        projects: [KEY],
        home: s.home,
        device: "dev-1",
        cwd: s.root,
        env: {},
        session: cacheSession(cache),
        handoff: launcher.handoff,
        now: clock.now,
      });

    expect(launch()).toBe(true);
    expect(launcher.count()).toBe(1);

    const running = runCloudReplyRefresherProcess(configEnv2(s, [KEY]), {
      now: clock.now,
      wait: clock.wait,
      fetch: net.fetch,
      socketFactory: fakeSockets(),
    });
    await clock.waitForWaiter();

    for (const target of [
      NOW + STAMP_INTERVAL_MS,
      NOW + 12_000,
      NOW + 17_000,
      NOW + 22_000,
      NOW + 27_000,
      NOW + 32_000,
      NOW + 37_000,
    ]) {
      await clock.advanceTo(target);
      cache.write(
        "issue.show",
        INPUT,
        JSON.stringify(ISSUE),
        target,
        target,
        cache.invalidations(),
      );
      if (target >= NOW + CLOUD_REPLY_REFRESH_RESPAWN_MS) {
        expect(launch()).toBe(false);
        expect(launcher.count()).toBe(1);
      }
    }

    await clock.advanceTo(
      NOW + 37_000 + CLOUD_REPLY_REFRESH_IDLE_MS + CLOUD_REPLY_REFRESH_CYCLE_MS,
    );
    await expect(running).resolves.toBe("idle");
  } finally {
    cache.close();
    s.close();
  }
});

test("after an idle stop the refresher clears the stamp so the next read starts exactly one", async () => {
  const s = fx.sandbox();
  const cache = await seeded(s, NOW, KEY);
  try {
    const clock = stepClock(NOW);
    const launcher = fakeHandoff();
    const net = fx.network(() => answer());
    const launch = () =>
      startCloudReplyRefresher({
        key: KEY,
        projects: [KEY],
        home: s.home,
        device: "dev-1",
        cwd: s.root,
        env: {},
        session: cacheSession(cache),
        handoff: launcher.handoff,
        now: clock.now,
      });

    expect(launch()).toBe(true);
    expect(launcher.count()).toBe(1);

    const running = runCloudReplyRefresherProcess(configEnv2(s, [KEY]), {
      now: clock.now,
      wait: clock.wait,
      fetch: net.fetch,
      socketFactory: fakeSockets(),
    });
    await clock.waitForWaiter();
    await clock.advanceTo(
      NOW + CLOUD_REPLY_REFRESH_IDLE_MS + CLOUD_REPLY_REFRESH_CYCLE_MS,
    );
    await expect(running).resolves.toBe("idle");

    expect(cache.readMeta(CLOUD_REPLY_REFRESH_SPAWN_META)).toBe(0);
    expect(launch()).toBe(true);
    expect(launcher.count()).toBe(2);
  } finally {
    cache.close();
    s.close();
  }
});

test("after a crash leaving a stale stamp a read before 10 s starts none and after 10 s starts one", async () => {
  const s = fx.sandbox();
  const cache = await seeded(s, NOW, KEY);
  try {
    cache.writeMeta(CLOUD_REPLY_REFRESH_SPAWN_META, NOW);
    const launcher = fakeHandoff();
    const launchAt = (at: number) =>
      startCloudReplyRefresher({
        key: KEY,
        projects: [KEY],
        home: s.home,
        device: "dev-1",
        cwd: s.root,
        env: {},
        session: cacheSession(cache),
        handoff: launcher.handoff,
        now: () => at,
      });

    expect(launchAt(NOW + CLOUD_REPLY_REFRESH_RESPAWN_MS - 1)).toBe(false);
    expect(launcher.count()).toBe(0);
    expect(launchAt(NOW + CLOUD_REPLY_REFRESH_RESPAWN_MS)).toBe(true);
    expect(launcher.count()).toBe(1);
  } finally {
    cache.close();
    s.close();
  }
});

test("a bound project that is not served yet can still start a refresher", async () => {
  const s = fx.sandbox();
  const cacheA = await seeded(s, NOW, KEY);
  const cacheB = await seeded(s, NOW, KEY_B);
  try {
    const clock = stepClock(NOW);
    const launcher = fakeHandoff();
    const net = fx.network(() => answer());
    const launchFor = (key: ReplyCacheKey, cache: ReplyCache) =>
      startCloudReplyRefresher({
        key,
        projects: [KEY, KEY_B],
        home: s.home,
        device: "dev-1",
        cwd: s.root,
        env: {},
        session: cacheSession(cache),
        handoff: launcher.handoff,
        now: clock.now,
      });

    expect(launchFor(KEY, cacheA)).toBe(true);
    expect(launcher.count()).toBe(1);

    const running = runCloudReplyRefresherProcess(configEnv2(s, [KEY]), {
      now: clock.now,
      wait: clock.wait,
      fetch: net.fetch,
      socketFactory: fakeSockets(),
    });
    await clock.waitForWaiter();

    const target = NOW + CLOUD_REPLY_REFRESH_RESPAWN_MS + 2_000;
    await clock.advanceTo(target);

    expect(launchFor(KEY, cacheA)).toBe(false);
    expect(launchFor(KEY_B, cacheB)).toBe(true);
    expect(launcher.count()).toBe(2);

    await clock.advanceTo(
      target + CLOUD_REPLY_REFRESH_IDLE_MS + CLOUD_REPLY_REFRESH_CYCLE_MS,
    );
    await expect(running).resolves.toBe("idle");
  } finally {
    cacheA.close();
    cacheB.close();
    s.close();
  }
});

test("a throwing stamp write leaves the refresher running", async () => {
  const s = fx.sandbox();
  const readAt = NOW + CLOUD_REPLY_REFRESH_AFTER_MS;
  const cache = await seeded(s, readAt, KEY);
  cache.close();
  const db = new Database(replyCachePath(s.home, KEY));
  try {
    db.exec(
      `CREATE TRIGGER block_spawn_insert BEFORE INSERT ON meta WHEN NEW.name = '${CLOUD_REPLY_REFRESH_SPAWN_META}' BEGIN SELECT RAISE(ABORT, 'stamp refused'); END;`,
    );
    db.exec(
      `CREATE TRIGGER block_spawn_update BEFORE UPDATE ON meta WHEN NEW.name = '${CLOUD_REPLY_REFRESH_SPAWN_META}' BEGIN SELECT RAISE(ABORT, 'stamp refused'); END;`,
    );
  } finally {
    db.close();
  }
  try {
    const clock = stepClock(readAt);
    const net = fx.network(() => answer());
    const running = runCloudReplyRefresherProcess(configEnv2(s, [KEY]), {
      now: clock.now,
      wait: clock.wait,
      fetch: net.fetch,
      socketFactory: fakeSockets(),
    });
    await clock.waitForWaiter();
    await clock.advanceTo(
      readAt + CLOUD_REPLY_REFRESH_IDLE_MS + CLOUD_REPLY_REFRESH_CYCLE_MS,
    );
    await expect(running).resolves.toBe("idle");
    expect(net.calls.length).toBeGreaterThanOrEqual(1);
  } finally {
    s.close();
  }
});
