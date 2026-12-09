import { expect, setDefaultTimeout, test } from "bun:test";
import {
  createSyncSocketHub,
  type SyncSocketBackoffOptions,
  type SyncSocketChange,
  type SyncSocketClientBugCause,
  type SyncSocketReloginCause,
  type SyncSocketStop,
  type SyncSocketSubscription,
} from "../../src/assembly/sync-socket-client.ts";
import type {
  SyncSocketFactoryPort,
  SyncSocketOpenInput,
  SyncSocketRefusal,
} from "../../src/ports/sync-socket.ts";

setDefaultTimeout(30_000);

const ORIGIN = "https://cloud.example.test";
const PROJECT = "forge";
const TOKEN = `fct_${"0".repeat(16)}.${"A".repeat(43)}`;

interface FakeSocket {
  readonly input: SyncSocketOpenInput;
  readyState: number;
  closeCalls: number;
  open(): void;
  frame(data: unknown): void;
  emitClose(close: {
    readonly code: number;
    readonly reason?: string;
    readonly refusal?: SyncSocketRefusal;
  }): void;
  close(): void;
}

interface TimerTask {
  readonly callback: () => void;
  readonly delayMs: number;
  cancelled: boolean;
  fired: boolean;
}

function fakeSockets() {
  const created: FakeSocket[] = [];
  const factory: SyncSocketFactoryPort = {
    open(input) {
      const socket: FakeSocket = {
        input,
        readyState: 0,
        closeCalls: 0,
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
            ...(close.refusal === undefined ? {} : { refusal: close.refusal }),
          });
        },
        close() {
          socket.closeCalls += 1;
          socket.readyState = 3;
        },
      };
      created.push(socket);
      return socket;
    },
  };
  return { created, factory };
}

function fakeTimers() {
  const tasks: TimerTask[] = [];
  const timers = {
    set(callback: () => void, delayMs: number) {
      const task: TimerTask = {
        callback,
        delayMs,
        cancelled: false,
        fired: false,
      };
      tasks.push(task);
      return {
        cancel() {
          task.cancelled = true;
        },
      };
    },
  };
  return {
    tasks,
    timers,
    pending() {
      return tasks.filter((task) => !task.cancelled && !task.fired);
    },
    next() {
      const task = tasks.find(
        (candidate) => !candidate.cancelled && !candidate.fired,
      );
      expect(task).toBeDefined();
      task!.fired = true;
      task!.callback();
    },
  };
}

function harness(backoff: SyncSocketBackoffOptions = {}) {
  const sockets = fakeSockets();
  const timers = fakeTimers();
  let now = 0;
  const hub = createSyncSocketHub({
    socketFactory: sockets.factory,
    timers: timers.timers,
    clock: { now: () => now },
    backoff: {
      initialMs: 10,
      maxMs: 80,
      jitterRatio: 0,
      ...backoff,
    },
  });
  return {
    sockets,
    timers,
    hub,
    advance(ms: number) {
      now += ms;
    },
  };
}

function subscription(overrides: Partial<SyncSocketSubscription> = {}) {
  const changes: SyncSocketChange[] = [];
  const relogins: SyncSocketReloginCause[] = [];
  const bugs: SyncSocketClientBugCause[] = [];
  let reselects = 0;
  let replaced = 0;
  const input: SyncSocketSubscription = {
    origin: ORIGIN,
    project: PROJECT,
    credential: () => TOKEN,
    selected: () => true,
    onChanged: (change: SyncSocketChange) => {
      changes.push(change);
    },
    reselect: () => {
      reselects += 1;
    },
    onStop: (stop: SyncSocketStop) => {
      if (stop.kind === "relogin") relogins.push(stop.cause);
      else if (stop.kind === "client-bug") bugs.push(stop.cause);
      else replaced += 1;
    },
    ...overrides,
  };
  return {
    input,
    changes,
    relogins,
    bugs,
    reselects: () => reselects,
    replaced: () => replaced,
  };
}

const flush = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

const changed = (head = 7): SyncSocketChange => ({
  epoch: "sha256:abc",
  head,
  issues: ["forge-1"],
});

test("agents on one machine share one socket and only the last dispose closes it", async () => {
  const h = harness();
  const first = subscription();
  const second = subscription();
  const firstClient = h.hub.acquire(first.input);
  const secondClient = h.hub.acquire(second.input);
  await flush();
  expect(h.sockets.created).toHaveLength(1);
  const socket = h.sockets.created[0]!;
  expect(socket.input.url).toBe(`wss://cloud.example.test/p/forge/sync`);
  socket.open();
  const frame = changed();
  socket.frame(JSON.stringify(frame));
  expect(first.changes).toEqual([frame]);
  expect(second.changes).toEqual([frame]);
  firstClient.dispose();
  expect(socket.closeCalls).toBe(0);
  secondClient.dispose();
  expect(socket.closeCalls).toBe(1);
  expect(h.timers.pending()).toEqual([]);
});

test("malformed oversized unknown and binary frames are ignored and a later valid push still reports", async () => {
  const h = harness();
  const agent = subscription();
  h.hub.acquire(agent.input);
  await flush();
  const socket = h.sockets.created[0]!;
  socket.open();
  socket.frame("not-json");
  socket.frame(JSON.stringify({ type: "hello", epoch: "sha256:abc", head: 1 }));
  socket.frame(
    JSON.stringify({
      type: "changed",
      epoch: "sha256:abc",
      head: "1",
      issues: [],
    }),
  );
  socket.frame(
    JSON.stringify({
      type: "changed",
      epoch: "x".repeat(5000),
      head: 1,
      issues: [],
    }),
  );
  socket.frame(new ArrayBuffer(4097));
  expect(agent.changes).toEqual([]);
  const frame = changed(8);
  socket.frame(JSON.stringify(frame));
  expect(agent.changes).toEqual([frame]);
});

for (const [code, cause] of [
  [4401, "revoked"],
  [4403, "expired"],
] as const)
  test(`close ${code} stops without reconnect and surfaces ${cause} re-login`, async () => {
    const h = harness();
    const agent = subscription();
    h.hub.acquire(agent.input);
    await flush();
    const socket = h.sockets.created[0]!;
    socket.open();
    socket.emitClose({ code });
    expect(agent.relogins).toEqual([cause]);
    expect(h.timers.pending()).toEqual([]);
    expect(h.sockets.created).toHaveLength(1);
  });

test("close 4409 stops without fighting the replacement socket", async () => {
  const h = harness();
  const agent = subscription();
  h.hub.acquire(agent.input);
  await flush();
  const socket = h.sockets.created[0]!;
  socket.open();
  socket.emitClose({ code: 4409 });
  expect(agent.replaced()).toBe(1);
  expect(agent.relogins).toEqual([]);
  expect(h.timers.pending()).toEqual([]);
  expect(h.sockets.created).toHaveLength(1);
});

test("close 4400 stops as a client bug without reconnecting", async () => {
  const h = harness();
  const agent = subscription();
  h.hub.acquire(agent.input);
  await flush();
  const socket = h.sockets.created[0]!;
  socket.open();
  socket.emitClose({ code: 4400 });
  expect(agent.bugs).toEqual(["bad-frame"]);
  expect(h.timers.pending()).toEqual([]);
  expect(h.sockets.created).toHaveLength(1);
});

test("close 4410 reselects before reconnecting through backoff", async () => {
  const h = harness();
  const agent = subscription();
  h.hub.acquire(agent.input);
  await flush();
  const socket = h.sockets.created[0]!;
  socket.open();
  socket.emitClose({ code: 4410 });
  await flush();
  expect(agent.reselects()).toBe(1);
  expect(h.sockets.created).toHaveLength(1);
  expect(h.timers.pending()).toHaveLength(1);
  h.timers.next();
  await flush();
  expect(h.sockets.created).toHaveLength(2);
});

test("a pre-upgrade auth refusal stops with a re-login signal and no reconnect", async () => {
  const h = harness();
  const agent = subscription();
  h.hub.acquire(agent.input);
  await flush();
  h.sockets.created[0]!.emitClose({
    code: 1006,
    refusal: { status: 401, code: "AUTH_REVOKED" },
  });
  expect(agent.relogins).toEqual(["refused"]);
  expect(h.timers.pending()).toEqual([]);
  expect(h.sockets.created).toHaveLength(1);
});

test("a pre-upgrade selection refusal reselects then reconnects", async () => {
  const h = harness();
  const agent = subscription();
  h.hub.acquire(agent.input);
  await flush();
  h.sockets.created[0]!.emitClose({
    code: 1006,
    refusal: { status: 409, code: "INPUT_CONFLICT" },
  });
  await flush();
  expect(agent.reselects()).toBe(1);
  expect(h.timers.pending()).toHaveLength(1);
  h.timers.next();
  await flush();
  expect(h.sockets.created).toHaveLength(2);
});

test("a pre-upgrade input refusal stops as a client bug", async () => {
  const h = harness();
  const agent = subscription();
  h.hub.acquire(agent.input);
  await flush();
  h.sockets.created[0]!.emitClose({
    code: 1006,
    refusal: { status: 400, code: "INPUT_INVALID" },
  });
  expect(agent.bugs).toEqual(["http-refusal"]);
  expect(h.timers.pending()).toEqual([]);
  expect(h.sockets.created).toHaveLength(1);
});

test("a pre-upgrade capacity refusal follows reconnect backoff", async () => {
  const h = harness();
  const agent = subscription();
  h.hub.acquire(agent.input);
  await flush();
  h.sockets.created[0]!.emitClose({
    code: 1006,
    refusal: { status: 429, code: "STORAGE_LIMIT_EXCEEDED" },
  });
  expect(agent.relogins).toEqual([]);
  expect(agent.bugs).toEqual([]);
  expect(h.timers.pending()).toHaveLength(1);
  h.timers.next();
  await flush();
  expect(h.sockets.created).toHaveLength(2);
});

test("no socket opens when the project is not v3 selected", async () => {
  const h = harness();
  const agent = subscription({ selected: () => false });
  h.hub.acquire(agent.input);
  await flush();
  expect(h.sockets.created).toEqual([]);
  expect(h.timers.pending()).toEqual([]);
  expect(agent.relogins).toEqual([]);
  expect(agent.bugs).toEqual([]);
});

test("reconnect backoff doubles then stays capped", async () => {
  const h = harness({ initialMs: 10, maxMs: 25, jitterRatio: 0, stableMs: 30 });
  const agent = subscription();
  h.hub.acquire(agent.input);
  await flush();
  for (const expected of [10, 20, 25, 25]) {
    h.sockets.created.at(-1)!.emitClose({ code: 1006 });
    expect(h.timers.pending().at(-1)?.delayMs).toBe(expected);
    h.timers.next();
    await flush();
  }
  expect(h.sockets.created).toHaveLength(5);
});

test("a live connection that was stable starts backoff again at the initial delay", async () => {
  const h = harness({ initialMs: 10, maxMs: 25, jitterRatio: 0, stableMs: 30 });
  const agent = subscription();
  h.hub.acquire(agent.input);
  await flush();
  h.sockets.created[0]!.emitClose({ code: 1006 });
  expect(h.timers.pending().at(-1)?.delayMs).toBe(10);
  h.timers.next();
  await flush();
  h.sockets.created[1]!.open();
  h.advance(31);
  h.sockets.created[1]!.emitClose({ code: 1006 });
  expect(h.timers.pending().at(-1)?.delayMs).toBe(10);
});

test("dispose closes the socket and leaves no reconnect timer behind", async () => {
  const h = harness();
  const agent = subscription();
  const client = h.hub.acquire(agent.input);
  await flush();
  const socket = h.sockets.created[0]!;
  socket.emitClose({ code: 1006 });
  expect(h.timers.pending()).toHaveLength(1);
  client.dispose();
  expect(socket.closeCalls).toBe(0);
  expect(h.timers.pending()).toEqual([]);
  await flush();
  expect(h.sockets.created).toHaveLength(1);
});

test("the bearer is passed only to the socket factory and never surfaces in errors or signals", async () => {
  const timers = fakeTimers();
  let seenUrl = "";
  let seenBearer = "";
  const factory: SyncSocketFactoryPort = {
    open(input) {
      seenUrl = input.url;
      seenBearer = input.bearer;
      throw new Error(`factory failure with bearer ${input.bearer}`);
    },
  };
  const hub = createSyncSocketHub({
    socketFactory: factory,
    timers: timers.timers,
    clock: { now: () => 0 },
    backoff: { initialMs: 10, maxMs: 20, jitterRatio: 0, stableMs: 30 },
  });
  const agent = subscription();
  hub.acquire(agent.input);
  await flush();
  expect(seenUrl).toBe(`wss://cloud.example.test/p/forge/sync`);
  expect(seenUrl).not.toContain(TOKEN);
  expect(seenBearer).toBe(TOKEN);
  expect(agent.bugs).toEqual(["factory"]);
  expect(JSON.stringify(agent.bugs)).not.toContain(TOKEN);
  expect(JSON.stringify(agent.relogins)).not.toContain(TOKEN);
});
