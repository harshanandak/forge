import { expect, setDefaultTimeout, test } from "bun:test";
import { resolveCredential } from "../../src/assembly/cloud-credential.ts";
import { cloudCredentialStore } from "../../src/assembly/cloud-credential-store.ts";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  cloudTokenHandle,
  cloudTokenReference,
  credentialStore,
  openCloudFiles,
  type CredentialEntry,
} from "../../src/assembly/cloud-profile.ts";
import {
  CLOUD_REPLY_REFRESH_AFTER_MS,
  CLOUD_REPLY_REFRESH_CYCLE_MS,
  CLOUD_REPLY_REFRESH_IDLE_MS,
} from "../../src/assembly/cloud-refresher.ts";
import { CLOUD_REPLY_FRESH_MS } from "../../src/assembly/cloud-reply-reads.ts";
import {
  CLOUD_REPLY_REFRESH_ENV,
  cloudReplyRefresherEnvironment,
  startCloudReplyRefresher,
} from "../../src/assembly/cloud-refresher-launch.ts";
import {
  readCloudReplyRefresherConfig,
  runCloudReplyRefresherProcess,
} from "../../src/assembly/cloud-refresher-process.ts";
import { cloudReplyCacheSecurity } from "../../src/assembly/cloud-replica.ts";
import { lockDirectory } from "../../src/adapters/fs/clone-files.ts";
import type { ProcessHandoffPort } from "../../src/ports/process-handoff.ts";
import {
  openReplyCache,
  replyCacheOriginRefresherLockPath,
  replyCacheRefresherLockPath,
} from "../../src/adapters/store-sqlite/reply-cache.ts";
import type {
  SyncSocketFactoryPort,
  SyncSocketOpenInput,
} from "../../src/ports/sync-socket.ts";
import * as fx from "./cloud-fixture.ts";

setDefaultTimeout(30_000);

const NOW = Date.UTC(2026, 10, 11);
const KEY = {
  origin: fx.ORIGIN,
  identity: fx.PROJECT_ID,
  project: fx.PROJECT,
};
const KEY_B = {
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

const configEnv = (s: fx.Sandbox) => ({
  [CLOUD_REPLY_REFRESH_ENV]: JSON.stringify({
    schema: 1,
    ...KEY,
    home: s.home,
    device: "dev-1",
  }),
});
const configEnv2 = (
  s: fx.Sandbox,
  keys: readonly { identity: string; project: string }[] = [KEY, KEY_B],
) => ({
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

async function seeded(
  s: fx.Sandbox,
  readAt: number,
  key: { identity: string; project: string } = KEY,
  credential: Partial<CredentialEntry> = {},
): Promise<void> {
  await credentialStore(openCloudFiles(s.home)).save(
    fx.entry(NOW, {
      identity: key.identity,
      project: key.project,
      ...credential,
    }),
  );
  const cache = await openReplyCache(
    s.home,
    { origin: fx.ORIGIN, ...key },
    cloudReplyCacheSecurity(),
  );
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

interface FakeSocket {
  readonly input: SyncSocketOpenInput;
  readyState: number;
  closeCalls: number;
  readonly sent: string[];
  send(data: string): void;
  open(): void;
  frame(data: unknown): void;
  emitClose(close: { readonly code: number; readonly reason?: string }): void;
  close(): void;
}

function fakeSockets() {
  const created: FakeSocket[] = [];
  let opened!: (socket: FakeSocket) => void;
  const first = new Promise<FakeSocket>((resolve) => {
    opened = resolve;
  });
  const factory: SyncSocketFactoryPort = {
    open(input) {
      const socket: FakeSocket = {
        input,
        readyState: 0,
        closeCalls: 0,
        sent: [],
        send(data) {
          socket.sent.push(data);
        },
        open() {
          socket.readyState = 1;
          input.events.open();
        },
        frame(data) {
          input.events.frame(data);
        },
        emitClose(close) {
          socket.readyState = 3;
          input.events.close({
            code: close.code,
            reason: close.reason ?? "",
          });
        },
        close() {
          socket.closeCalls += 1;
          socket.readyState = 3;
        },
      };
      created.push(socket);
      opened(socket);
      return socket;
    },
  };
  return { created, factory, first };
}

function controlledClock(start: number) {
  let time = start;
  let finished = false;
  const waits: (() => void)[] = [];
  const release = () => {
    for (const resolve of waits.splice(0)) resolve();
  };
  return {
    now: () => time,
    wait: (_ms: number) => {
      if (finished) return Promise.resolve();
      return new Promise<void>((resolve) => {
        waits.push(() => resolve());
      });
    },
    advance(ms: number) {
      time += ms;
      release();
    },
    finish() {
      if (!finished) time += CLOUD_REPLY_REFRESH_IDLE_MS;
      finished = true;
      release();
    },
  };
}

function recordingSyncTimers() {
  const delays: number[] = [];
  return {
    delays,
    timers: {
      set(_callback: () => void, delayMs: number) {
        delays.push(delayMs);
        return { cancel: () => {} };
      },
    },
  };
}

const flush = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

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
      socketFactory: fakeSockets().factory,
    });
    expect(result).toBe("idle");
    expect(net.calls.length).toBe(1);
    expect((net.calls[0]!.body as { op: string }).op).toBe("issue.show");
    expect(net.calls.map((call) => call.url)).toEqual([
      `${fx.ORIGIN}/p/${fx.PROJECT}/command`,
    ]);
    const cache = await openReplyCache(s.home, KEY, cloudReplyCacheSecurity());
    try {
      expect(cache!.read("issue.show", INPUT, readAt)).toBeDefined();
    } finally {
      cache!.close();
    }
  } finally {
    s.close();
  }
});

test("the process inherits what it needs to reach the same credential store", () => {
  const store = {
    FORGE_SECRET_PLUGIN: "/opt/plugin",
    XDG_RUNTIME_DIR: "/run/user/1000",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/private-bus",
  };
  const env = cloudReplyRefresherEnvironment(
    { origin: fx.ORIGIN, home: "/home/test", device: "dev-1", projects: [] },
    { ...store, UNRELATED: "dropped" },
  );
  expect(env).toMatchObject(store);
  expect(env.UNRELATED).toBeUndefined();
});

test("the process resolves a reference credential through the injected handle store", async () => {
  const s = fx.sandbox();
  try {
    const readAt = NOW + CLOUD_REPLY_REFRESH_AFTER_MS;
    const id = randomBytes(8).toString("hex");
    const token = `fct_${id}.${randomBytes(32).toString("base64url")}`;
    await seeded(s, readAt, KEY, { id, token: cloudTokenReference(id) });
    const values = new Map([[cloudTokenHandle(id), token]]);
    const handles = {
      backend: "memory" as const,
      get: (name: string) => Promise.resolve(values.get(name)),
      set: (name: string, value: string) => {
        values.set(name, value);
        return Promise.resolve(true as const);
      },
      delete: (name: string) => {
        values.delete(name);
        return Promise.resolve(true as const);
      },
    };
    const net = fx.network(() => answer());
    const clock = refresherClock(readAt, net);
    const result = await runCloudReplyRefresherProcess(configEnv(s), {
      now: clock.now,
      wait: clock.wait,
      fetch: net.fetch,
      socketFactory: fakeSockets().factory,
      handles,
    });
    expect(result).toBe("idle");
    expect(net.calls).toHaveLength(1);
    expect(net.calls[0]!.headers.authorization).toBe(`Bearer ${token}`);
    expect(JSON.stringify(net.calls[0]!.headers)).not.toContain(
      cloudTokenReference(id),
    );
  } finally {
    s.close();
  }
});

test("the process resolves a credential a save migrated from inline tokens", async () => {
  const s = fx.sandbox();
  try {
    const readAt = NOW + CLOUD_REPLY_REFRESH_AFTER_MS;
    const id = randomBytes(8).toString("hex");
    const token = `fct_${id}.${randomBytes(32).toString("base64url")}`;
    await seeded(s, readAt, KEY, { id, token });
    const credentialsPath = join(s.home, ".forge", "cloud", "credentials.json");
    expect(readFileSync(credentialsPath, "utf8")).toContain(token);
    const values = new Map<string, string>();
    const handles = {
      backend: "memory" as const,
      get: (name: string) => Promise.resolve(values.get(name)),
      set: (name: string, value: string) => {
        values.set(name, value);
        return Promise.resolve(true as const);
      },
      delete: (name: string) => {
        values.delete(name);
        return Promise.resolve(true as const);
      },
    };
    await credentialStore(openCloudFiles(s.home), { handles }).save(
      fx.entry(NOW, {
        identity: KEY.identity,
        project: KEY.project,
        id,
        token,
      }),
    );
    expect(readFileSync(credentialsPath, "utf8")).not.toContain(token);
    expect(readFileSync(credentialsPath, "utf8")).not.toContain("fct_");
    const net = fx.network(() => answer());
    const clock = refresherClock(readAt, net);
    const result = await runCloudReplyRefresherProcess(configEnv(s), {
      now: clock.now,
      wait: clock.wait,
      fetch: net.fetch,
      socketFactory: fakeSockets().factory,
      handles,
    });
    expect(result).toBe("idle");
    expect(net.calls).toHaveLength(1);
    expect(net.calls[0]!.headers.authorization).toBe(`Bearer ${token}`);
  } finally {
    s.close();
  }
});

test("a pushed change refreshes the matching hot cached row and shutdown releases the socket", async () => {
  const s = fx.sandbox();
  try {
    await seeded(s, NOW);
    let seenRefresh!: () => void;
    const refreshRequested = new Promise<void>((resolve) => {
      seenRefresh = resolve;
    });
    const net = fx.network(() => {
      seenRefresh();
      return answer();
    });
    const clock = controlledClock(NOW);
    const sockets = fakeSockets();
    const running = runCloudReplyRefresherProcess(configEnv(s), {
      now: clock.now,
      wait: clock.wait,
      fetch: net.fetch,
      socketFactory: sockets.factory,
    });
    const socket = await sockets.first;
    expect(sockets.created).toHaveLength(1);
    expect(socket.input.url).toBe("wss://forge.example.test/p/proj/sync");
    expect(socket.input.bearer).toBe(fx.entry(NOW).token);
    socket.open();
    socket.frame(
      JSON.stringify({
        type: "changed",
        epoch: "sha256:abc",
        head: 8,
        issues: ["forge-1"],
      }),
    );
    await refreshRequested;
    clock.finish();
    await expect(running).resolves.toBe("idle");
    expect(net.calls).toHaveLength(1);
    expect((net.calls[0]!.body as { op: string }).op).toBe("issue.show");
    expect(socket.closeCalls).toBe(1);
  } finally {
    s.close();
  }
});

test("a resync frame refreshes the hot cached row and hello is sent on open", async () => {
  const s = fx.sandbox();
  try {
    await seeded(s, NOW);
    let seenRefresh!: () => void;
    const refreshRequested = new Promise<void>((resolve) => {
      seenRefresh = resolve;
    });
    const net = fx.network(() => {
      seenRefresh();
      return answer();
    });
    const clock = controlledClock(NOW);
    const sockets = fakeSockets();
    const running = runCloudReplyRefresherProcess(configEnv(s), {
      now: clock.now,
      wait: clock.wait,
      fetch: net.fetch,
      socketFactory: sockets.factory,
    });
    const socket = await sockets.first;
    socket.open();
    expect(socket.sent).toEqual([
      JSON.stringify({ type: "hello", epoch: "", head: 0 }),
    ]);
    socket.frame(
      JSON.stringify({ type: "resync", epoch: "sha256:abc", head: 8 }),
    );
    await refreshRequested;
    clock.finish();
    await expect(running).resolves.toBe("idle");
    expect(net.calls).toHaveLength(1);
    expect((net.calls[0]!.body as { op: string }).op).toBe("issue.show");
  } finally {
    s.close();
  }
});

test("a terminal sync close does not spin reconnect timers while polling continues", async () => {
  const s = fx.sandbox();
  try {
    const readAt = NOW + CLOUD_REPLY_REFRESH_AFTER_MS;
    await seeded(s, readAt);
    let seenFirst!: () => void;
    let releaseFirst!: () => void;
    const firstRequested = new Promise<void>((resolve) => {
      seenFirst = resolve;
    });
    const firstReply = new Promise<Response>((resolve) => {
      releaseFirst = () => resolve(answer());
    });
    const net = fx.network(
      () => {
        seenFirst();
        return firstReply;
      },
      () => answer(),
    );
    const clock = controlledClock(readAt);
    const sockets = fakeSockets();
    const syncTimers = recordingSyncTimers();
    const running = runCloudReplyRefresherProcess(configEnv(s), {
      now: clock.now,
      wait: clock.wait,
      fetch: net.fetch,
      socketFactory: sockets.factory,
      syncTimers: syncTimers.timers,
    });
    try {
      const socket = await sockets.first;
      await firstRequested;
      expect(sockets.created).toHaveLength(1);
      socket.open();
      socket.emitClose({ code: 4401, reason: "token revoked" });
      await flush();
      expect(sockets.created).toHaveLength(1);
      expect(syncTimers.delays).toEqual([]);
      releaseFirst();
      await flush();
      const cache = await openReplyCache(
        s.home,
        KEY,
        cloudReplyCacheSecurity(),
      );
      try {
        expect(cache?.read("issue.show", INPUT, readAt)).toBeUndefined();
      } finally {
        cache?.close();
      }
      await seeded(s, readAt);
      clock.advance(CLOUD_REPLY_REFRESH_AFTER_MS);
      await flush();
      expect(net.calls).toHaveLength(2);
      expect(sockets.created).toHaveLength(1);
      expect(syncTimers.delays).toEqual([]);
      clock.finish();
      await expect(running).resolves.toBe("idle");
    } finally {
      releaseFirst();
      clock.finish();
      await running.catch(() => undefined);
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
        socketFactory: fakeSockets().factory,
      }),
    ).resolves.toBe("idle");
    expect(net.calls.length).toBe(1);
  } finally {
    s.close();
  }
});

async function cachedEntry(s: fx.Sandbox, key: typeof KEY | typeof KEY_B) {
  const cache = await openReplyCache(s.home, key, cloudReplyCacheSecurity());
  try {
    return cache?.read("issue.show", INPUT, NOW);
  } finally {
    cache?.close();
  }
}

test("two bound projects on one origin spawn once with the union under one origin lock key", () => {
  const s = fx.sandbox();
  try {
    const starts: Parameters<ProcessHandoffPort["start"]>[] = [];
    const handoff: ProcessHandoffPort = {
      start: (...args) => {
        starts.push(args);
        return Promise.resolve();
      },
    };
    const session = {
      readMeta: () => undefined,
      writeMeta: () => true,
    };
    const first = startCloudReplyRefresher({
      key: KEY,
      projects: [KEY, KEY_B],
      home: s.home,
      device: "dev-1",
      cwd: s.root,
      env: {},
      session,
      handoff,
      now: () => NOW,
    });
    const second = startCloudReplyRefresher({
      key: KEY_B,
      projects: [KEY, KEY_B],
      home: s.home,
      device: "dev-1",
      cwd: s.root,
      env: {},
      session,
      handoff,
      now: () => NOW + 1_000,
    });
    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(starts).toHaveLength(1);
    const encoded = starts[0]![2].env[CLOUD_REPLY_REFRESH_ENV];
    expect(JSON.parse(encoded!)).toEqual({
      schema: 2,
      origin: fx.ORIGIN,
      home: s.home,
      device: "dev-1",
      projects: [
        { identity: KEY.identity, project: KEY.project },
        { identity: KEY_B.identity, project: KEY_B.project },
      ],
    });
    expect(replyCacheOriginRefresherLockPath(s.home, fx.ORIGIN)).not.toBe(
      replyCacheOriginRefresherLockPath(s.home, fx.OTHER_ORIGIN),
    );
  } finally {
    s.close();
  }
});

test("a second schema 2 process attaches on the one origin lock without a cloud request", async () => {
  const s = fx.sandbox();
  try {
    await seeded(s, NOW, KEY);
    await seeded(s, NOW, KEY_B);
    const held = lockDirectory(
      replyCacheOriginRefresherLockPath(s.home, fx.ORIGIN),
    );
    const net = fx.network(() => answer());
    try {
      await expect(
        runCloudReplyRefresherProcess(configEnv2(s), { fetch: net.fetch }),
      ).resolves.toBe("attached");
    } finally {
      held.release();
    }
    expect(net.calls).toHaveLength(0);
  } finally {
    s.close();
  }
});

test("a pushed change in project A refreshes only A and a pushed change in project B refreshes only B for the same op input and issue", async () => {
  const s = fx.sandbox();
  try {
    await seeded(s, NOW, KEY);
    await seeded(s, NOW, KEY_B);
    let seenRefresh!: () => void;
    const refreshRequested = new Promise<void>((resolve) => {
      seenRefresh = resolve;
    });
    const updated = { ...ISSUE, title: "Renamed", revision: 4 };
    const net = fx.network(() => {
      seenRefresh();
      return fx.json({
        ok: true,
        op: "issue.show",
        status: "OK",
        result: updated,
        warnings: [],
      });
    });
    const clock = controlledClock(NOW);
    const sockets = fakeSockets();
    const running = runCloudReplyRefresherProcess(configEnv2(s), {
      now: clock.now,
      wait: clock.wait,
      fetch: net.fetch,
      socketFactory: sockets.factory,
    });
    try {
      await sockets.first;
      for (
        let attempt = 0;
        attempt < 100 && sockets.created.length < 2;
        attempt++
      )
        await flush();
      expect(sockets.created).toHaveLength(2);
      const socketA = sockets.created.find((socket) =>
        socket.input.url.endsWith("/p/proj/sync"),
      )!;
      const socketB = sockets.created.find((socket) =>
        socket.input.url.endsWith("/p/proj2/sync"),
      )!;
      socketA.open();
      socketB.open();
      socketA.frame(
        JSON.stringify({
          type: "changed",
          epoch: "sha256:abc",
          head: 8,
          issues: ["forge-1"],
        }),
      );
      await refreshRequested;
      await flush();
      expect(net.calls.map((call) => call.url)).toEqual([
        `${fx.ORIGIN}/p/proj/command`,
      ]);
      expect((await cachedEntry(s, KEY))?.result).toContain('"revision":4');
      expect(await cachedEntry(s, KEY_B)).toEqual({
        result: JSON.stringify(ISSUE),
        fetchedAt: NOW,
      });
      socketB.frame(
        JSON.stringify({
          type: "changed",
          epoch: "sha256:def",
          head: 9,
          issues: ["forge-1"],
        }),
      );
      clock.advance(250);
      for (let attempt = 0; attempt < 100 && net.calls.length < 2; attempt++)
        await flush();
      expect(net.calls.map((call) => call.url)).toEqual([
        `${fx.ORIGIN}/p/proj/command`,
        `${fx.ORIGIN}/p/proj2/command`,
      ]);
      expect((await cachedEntry(s, KEY_B))?.result).toContain('"revision":4');
      expect((await cachedEntry(s, KEY))?.result).toContain('"revision":4');
      clock.finish();
      await expect(running).resolves.toBe("idle");
    } finally {
      clock.finish();
      await running.catch(() => undefined);
    }
  } finally {
    s.close();
  }
});

test("the schema 2 daemon stays alive while one project is active and exits when every project is idle", async () => {
  const s = fx.sandbox();
  try {
    await seeded(s, NOW, KEY);
    await seeded(s, NOW - CLOUD_REPLY_REFRESH_IDLE_MS, KEY_B);
    const clock = controlledClock(NOW);
    const sockets = fakeSockets();
    const net = fx.network(() => answer());
    let settled = false;
    const running = runCloudReplyRefresherProcess(configEnv2(s), {
      now: clock.now,
      wait: clock.wait,
      fetch: net.fetch,
      socketFactory: sockets.factory,
    }).then((value) => {
      settled = true;
      return value;
    });
    try {
      await sockets.first;
      for (let attempt = 0; attempt < 20; attempt++) await flush();
      expect(settled).toBe(false);
      clock.finish();
      await expect(running).resolves.toBe("idle");
      expect(settled).toBe(true);
    } finally {
      clock.finish();
      await running.catch(() => undefined);
    }
  } finally {
    s.close();
  }
});

test("a legacy per-project lock held by a live process skips that project and serves the other", async () => {
  const s = fx.sandbox();
  try {
    const readAt = NOW + CLOUD_REPLY_REFRESH_AFTER_MS;
    await seeded(s, readAt, KEY);
    await seeded(s, readAt, KEY_B);
    const held = lockDirectory(replyCacheRefresherLockPath(s.home, KEY));
    const net = fx.network(() => answer());
    const clock = refresherClock(readAt, net);
    try {
      await expect(
        runCloudReplyRefresherProcess(configEnv2(s), {
          now: clock.now,
          wait: clock.wait,
          fetch: net.fetch,
          socketFactory: fakeSockets().factory,
        }),
      ).resolves.toBe("idle");
    } finally {
      held.release();
    }
    expect(net.calls.map((call) => call.url)).toEqual([
      `${fx.ORIGIN}/p/proj2/command`,
    ]);
    expect(await cachedEntry(s, KEY)).toEqual({
      result: JSON.stringify(ISSUE),
      fetchedAt: NOW,
    });
    expect((await cachedEntry(s, KEY_B))?.fetchedAt).toBe(readAt);
  } finally {
    s.close();
  }
});

test("missing credentials exit quietly, release the lock and make no cloud request", async () => {
  const s = fx.sandbox();
  try {
    const cache = await openReplyCache(s.home, KEY, cloudReplyCacheSecurity());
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

const CHANGED_FRAME = (head: number) =>
  JSON.stringify({
    type: "changed",
    epoch: "sha256:abc",
    head,
    issues: ["forge-1"],
  });
const proj2Socket = (sockets: ReturnType<typeof fakeSockets>) =>
  sockets.created.find((socket) => socket.input.url.endsWith("/p/proj2/sync"));
const projSocket = (sockets: ReturnType<typeof fakeSockets>) =>
  sockets.created.find((socket) => socket.input.url.endsWith("/p/proj/sync"));

test("a project bound after the daemon spawned is served on the next cycle", async () => {
  const s = fx.sandbox();
  try {
    await seeded(s, NOW, KEY);
    const net = fx.network(() => answer());
    const clock = controlledClock(NOW);
    const sockets = fakeSockets();
    const running = runCloudReplyRefresherProcess(configEnv2(s, [KEY]), {
      now: clock.now,
      wait: clock.wait,
      fetch: net.fetch,
      socketFactory: sockets.factory,
    });
    try {
      await sockets.first;
      expect(sockets.created).toHaveLength(1);
      await seeded(s, NOW, KEY_B);
      clock.advance(250);
      for (
        let attempt = 0;
        attempt < 100 && proj2Socket(sockets) === undefined;
        attempt++
      )
        await flush();
      const socketB = proj2Socket(sockets);
      expect(socketB).toBeDefined();
      socketB!.open();
      socketB!.frame(CHANGED_FRAME(8));
      for (let attempt = 0; attempt < 100 && net.calls.length < 1; attempt++)
        await flush();
      expect(net.calls.map((call) => call.url)).toEqual([
        `${fx.ORIGIN}/p/proj2/command`,
      ]);
      clock.finish();
      await expect(running).resolves.toBe("idle");
    } finally {
      clock.finish();
      await running.catch(() => undefined);
    }
  } finally {
    s.close();
  }
});

test("an unbound project is torn down while its sibling keeps being served", async () => {
  const s = fx.sandbox();
  try {
    await seeded(s, NOW, KEY);
    await seeded(s, NOW, KEY_B);
    const net = fx.network(() => answer());
    const clock = controlledClock(NOW);
    const sockets = fakeSockets();
    const running = runCloudReplyRefresherProcess(configEnv2(s), {
      now: clock.now,
      wait: clock.wait,
      fetch: net.fetch,
      socketFactory: sockets.factory,
    });
    try {
      await sockets.first;
      for (
        let attempt = 0;
        attempt < 100 && sockets.created.length < 2;
        attempt++
      )
        await flush();
      const socketA = projSocket(sockets)!;
      const socketB = proj2Socket(sockets)!;
      socketA.open();
      socketB.open();
      await credentialStore(openCloudFiles(s.home)).removeByIdentity(
        KEY_B.identity,
      );
      clock.advance(250);
      for (
        let attempt = 0;
        attempt < 100 && socketB.closeCalls === 0;
        attempt++
      )
        await flush();
      expect(socketB.closeCalls).toBe(1);
      expect(socketA.closeCalls).toBe(0);
      socketA.frame(CHANGED_FRAME(8));
      for (let attempt = 0; attempt < 100 && net.calls.length < 1; attempt++)
        await flush();
      expect(net.calls.map((call) => call.url)).toEqual([
        `${fx.ORIGIN}/p/proj/command`,
      ]);
      clock.finish();
      await expect(running).resolves.toBe("idle");
    } finally {
      clock.finish();
      await running.catch(() => undefined);
    }
  } finally {
    s.close();
  }
});

test("one project whose refresh is refused releases its socket and the others keep being served", async () => {
  const s = fx.sandbox();
  try {
    const start = NOW + CLOUD_REPLY_REFRESH_AFTER_MS;
    await seeded(s, start, KEY);
    await seeded(s, start, KEY_B);
    const net = fx.network((call) =>
      call.url.endsWith("/p/proj2/command")
        ? fx.json(
            {
              ok: false,
              status: "FAIL",
              error: { code: "AUTH_REVOKED", message: "revoked" },
              warnings: [],
            },
            401,
          )
        : answer(),
    );
    const clock = controlledClock(start);
    const sockets = fakeSockets();
    const running = runCloudReplyRefresherProcess(configEnv2(s), {
      now: clock.now,
      wait: clock.wait,
      fetch: net.fetch,
      socketFactory: sockets.factory,
    });
    try {
      await sockets.first;
      for (
        let attempt = 0;
        attempt < 100 && sockets.created.length < 2;
        attempt++
      )
        await flush();
      const socketA = projSocket(sockets)!;
      const socketB = proj2Socket(sockets)!;
      for (let attempt = 0; attempt < 100 && net.calls.length < 2; attempt++)
        await flush();
      clock.advance(250);
      for (
        let attempt = 0;
        attempt < 100 && socketB.closeCalls === 0;
        attempt++
      )
        await flush();
      expect(socketB.closeCalls).toBe(1);
      expect(socketA.closeCalls).toBe(0);
      for (
        let attempt = 0;
        attempt < 100 && existsSync(replyCacheRefresherLockPath(s.home, KEY_B));
        attempt++
      )
        await flush();
      expect(existsSync(replyCacheRefresherLockPath(s.home, KEY_B))).toBe(
        false,
      );
      clock.finish();
      await expect(running).resolves.toBe("credentials");
    } finally {
      clock.finish();
      await running.catch(() => undefined);
    }
  } finally {
    s.close();
  }
});

test("a setup that throws after the origin lock is taken releases it and a later run can take it", async () => {
  const s = fx.sandbox();
  try {
    await seeded(s, NOW, KEY);
    const net = fx.network(() => answer());
    const throwing = {
      fetch: net.fetch,
      get socketFactory(): SyncSocketFactoryPort {
        throw new Error("socket factory failed");
      },
    };
    await expect(
      runCloudReplyRefresherProcess(configEnv2(s, [KEY]), throwing),
    ).resolves.toBe("failed");
    expect(
      existsSync(replyCacheOriginRefresherLockPath(s.home, fx.ORIGIN)),
    ).toBe(false);
    const held = lockDirectory(
      replyCacheOriginRefresherLockPath(s.home, fx.ORIGIN),
    );
    held.release();
    expect(net.calls).toHaveLength(0);
  } finally {
    s.close();
  }
});

test("one idle project does not hide another project's credential failure", async () => {
  const s = fx.sandbox();
  try {
    const readAt = NOW + CLOUD_REPLY_REFRESH_AFTER_MS;
    await seeded(s, readAt, KEY);
    await credentialStore(openCloudFiles(s.home)).save(
      fx.entry(NOW, {
        identity: KEY_B.identity,
        project: KEY_B.project,
        expiresAt: new Date(NOW - 1_000).toISOString(),
      }),
    );
    const cache = await openReplyCache(
      s.home,
      KEY_B,
      cloudReplyCacheSecurity(),
    );
    cache?.close();
    const net = fx.network(() => answer());
    const clock = refresherClock(readAt, net);
    await expect(
      runCloudReplyRefresherProcess(configEnv2(s), {
        now: clock.now,
        wait: clock.wait,
        fetch: net.fetch,
        socketFactory: fakeSockets().factory,
      }),
    ).resolves.toBe("credentials");
    expect(net.calls.map((call) => call.url)).toEqual([
      `${fx.ORIGIN}/p/proj/command`,
    ]);
  } finally {
    s.close();
  }
});

test("credential reads from separate stores never overlap in the handle store and one failure does not block the next", async () => {
  const s = fx.sandbox();
  try {
    const files = openCloudFiles(s.home);
    const id = randomBytes(8).toString("hex");
    const token = `fct_${id}.${randomBytes(32).toString("base64url")}`;
    await credentialStore(files).save(
      fx.entry(NOW, { id, token: cloudTokenReference(id) }),
    );
    let running = 0;
    let most = 0;
    let calls = 0;
    const handles = {
      backend: "memory" as const,
      get: async () => {
        most = Math.max(most, ++running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running--;
        if (++calls === 1) throw new Error("first read fails");
        return token;
      },
      set: () => Promise.resolve(true as const),
      delete: () => Promise.resolve(true as const),
    };
    const read = () =>
      resolveCredential(
        cloudCredentialStore(files, {
          root: s.root,
          home: s.home,
          env: {},
          handles,
        }),
        { origin: fx.ORIGIN, identity: fx.PROJECT_ID, project: fx.PROJECT },
        NOW,
      ).then(
        (found) => found.token,
        () => "failed",
      );
    expect(await Promise.all([read(), read(), read()])).toEqual([
      "failed",
      token,
      token,
    ]);
    expect(most).toBe(1);
  } finally {
    s.close();
  }
});

test("startCloudReplyRefresher refuses a relative home or invalid device before writing a stamp or spawning", () => {
  const s = fx.sandbox();
  try {
    for (const [home, device] of [
      ["relative/home", "dev-1"],
      [s.home, "dev 1"],
      [s.home, "dev/1"],
      [s.home, "dev\\1"],
      [s.home, ""],
    ] as const) {
      let starts = 0;
      let writes = 0;
      const started = startCloudReplyRefresher({
        key: KEY,
        home,
        device,
        cwd: s.root,
        env: {},
        session: {
          readMeta: () => undefined,
          writeMeta: () => {
            writes += 1;
            return true;
          },
        },
        handoff: {
          start: () => {
            starts += 1;
            return Promise.resolve();
          },
        },
        now: () => NOW,
      });
      expect(started).toBe(false);
      expect(writes).toBe(0);
      expect(starts).toBe(0);
    }
  } finally {
    s.close();
  }
});

test("readCloudReplyRefresherConfig refuses malformed configs", () => {
  const s = fx.sandbox();
  try {
    const valid2 = {
      schema: 2,
      origin: fx.ORIGIN,
      home: s.home,
      device: "dev-1",
      projects: [{ identity: KEY.identity, project: KEY.project }],
    };
    const cases: readonly [string, Record<string, unknown>][] = [
      ["unknown schema", { ...valid2, schema: 3 }],
      ["extra key", { ...valid2, extra: true }],
      ["relative home", { ...valid2, home: "relative/home" }],
      ["device with whitespace", { ...valid2, device: "dev 1" }],
      ["empty projects", { ...valid2, projects: [] }],
      [
        "duplicate project",
        {
          ...valid2,
          projects: [
            { identity: KEY.identity, project: KEY.project },
            { identity: KEY.identity, project: KEY.project },
          ],
        },
      ],
    ];
    for (const [label, config] of cases) {
      expect(
        readCloudReplyRefresherConfig({
          [CLOUD_REPLY_REFRESH_ENV]: JSON.stringify(config),
        }),
        label,
      ).toBeUndefined();
    }
  } finally {
    s.close();
  }
});

test("an open socket keeps reads fresh without polling until a push names the issue or the socket drops", async () => {
  const s = fx.sandbox();
  try {
    await seeded(s, NOW);
    const net = fx.network(() => answer());
    const clock = controlledClock(NOW);
    const sockets = fakeSockets();
    const cache = (await openReplyCache(
      s.home,
      KEY,
      cloudReplyCacheSecurity(),
    ))!;
    const running = runCloudReplyRefresherProcess(configEnv(s), {
      now: clock.now,
      wait: clock.wait,
      fetch: net.fetch,
      socketFactory: sockets.factory,
      syncTimers: recordingSyncTimers().timers,
    });
    const settle = async () => {
      for (let turn = 0; turn < 5; turn += 1) await flush();
    };
    const pass = async (ms: number) => {
      let oldest = 0;
      for (let gone = 0; gone < ms; gone += CLOUD_REPLY_REFRESH_CYCLE_MS) {
        clock.advance(CLOUD_REPLY_REFRESH_CYCLE_MS);
        await settle();
        const entry = cache.read("issue.show", INPUT, clock.now())!;
        oldest = Math.max(oldest, clock.now() - entry.fetchedAt);
      }
      return oldest;
    };
    const frame = (value: object) =>
      sockets.created[0]!.frame(
        JSON.stringify({ epoch: "sha256:abc", ...value }),
      );
    try {
      const socket = await sockets.first;
      await settle();
      socket.open();
      frame({ type: "ok", head: 8, reply: "hello", last: true });
      await pass(3_000);
      expect(net.calls).toHaveLength(1);
      expect(await pass(30_000)).toBeLessThan(CLOUD_REPLY_FRESH_MS);
      expect(net.calls).toHaveLength(1);
      frame({ type: "changed", head: 9, issues: ["forge-2"] });
      await pass(3_000);
      expect(net.calls).toHaveLength(1);
      frame({ type: "changed", head: 10, issues: ["forge-1"] });
      await pass(3_000);
      expect(net.calls).toHaveLength(2);
      socket.emitClose({ code: 1006 });
      await pass(5_000);
      expect(net.calls.length).toBeGreaterThanOrEqual(6);
    } finally {
      clock.finish();
      await running.catch(() => undefined);
      cache.close();
    }
  } finally {
    s.close();
  }
});
