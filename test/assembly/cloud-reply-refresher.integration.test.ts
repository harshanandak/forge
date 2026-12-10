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
} from "../../src/assembly/cloud-refresher.ts";
import { CLOUD_REPLY_REFRESH_ENV } from "../../src/assembly/cloud-refresher-launch.ts";
import { runCloudReplyRefresherProcess } from "../../src/assembly/cloud-refresher-process.ts";
import { cloudReplyCacheSecurity } from "../../src/assembly/cloud-replica.ts";
import { lockDirectory } from "../../src/adapters/fs/clone-files.ts";
import {
  openReplyCache,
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
  const cache = await openReplyCache(s.home, KEY, cloudReplyCacheSecurity());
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
      clock.advance(CLOUD_REPLY_REFRESH_AFTER_MS);
      await flush();
      expect(net.calls).toHaveLength(2);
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
