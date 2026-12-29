import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import {
  createSyncSocketHub,
  type SyncSocketBackoffOptions,
  type SyncSocketChange,
  type SyncSocketHello,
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
const DEPARTED_TOKEN = `fct_${"1".repeat(16)}.${"B".repeat(43)}`;

interface FakeSocket {
  readonly input: SyncSocketOpenInput;
  readyState: number;
  closeCalls: number;
  readonly sent: string[];
  send(data: string): void;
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
      const task = tasks
        .toSorted((a, b) => a.delayMs - b.delayMs)
        .find((candidate) => !candidate.cancelled && !candidate.fired);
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
  const resyncs: string[] = [];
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
    onResync: () => {
      resyncs.push("resync");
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
    resyncs,
    reselects: () => reselects,
    replaced: () => replaced,
  };
}

const flush = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const reply = { reply: "hello", last: true };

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
  socket.frame(JSON.stringify({ type: "changed", ...frame }));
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
  const wire = JSON.stringify({ type: "changed", ...frame });
  const binary = new TextEncoder().encode(wire);
  socket.frame(binary);
  socket.frame(
    binary.buffer.slice(
      binary.byteOffset,
      binary.byteOffset + binary.byteLength,
    ),
  );
  expect(agent.changes).toEqual([]);
  socket.frame(wire);
  expect(agent.changes).toEqual([frame]);
});

test("a clearly oversized string is rejected before UTF-8 encoding", async () => {
  const h = harness();
  const agent = subscription();
  h.hub.acquire(agent.input);
  await flush();
  const socket = h.sockets.created[0]!;
  socket.open();
  const encoder = spyOn(TextEncoder.prototype, "encode");
  try {
    socket.frame("x".repeat(4097));
    expect(agent.changes).toEqual([]);
    expect(encoder.mock.calls).toEqual([]);
  } finally {
    encoder.mockRestore();
  }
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

test("a queued 4410 reselection moves off a subscriber disposed before the microtask", async () => {
  const h = harness();
  const departed = subscription();
  const departedClient = h.hub.acquire(departed.input);
  await flush();
  const surviving = subscription();
  h.hub.acquire(surviving.input);
  const socket = h.sockets.created[0]!;
  socket.open();
  socket.emitClose({ code: 4410 });
  departedClient.dispose();
  await flush();
  expect(departed.reselects()).toBe(0);
  expect(surviving.reselects()).toBe(1);
  expect(h.timers.pending()).toHaveLength(1);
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

test("selection is read again after the credential lookup before opening", async () => {
  const h = harness();
  let selected = true;
  const agent = subscription({
    selected: () => selected,
    credential: () => {
      selected = false;
      return TOKEN;
    },
  });
  h.hub.acquire(agent.input);
  await flush();
  expect(h.sockets.created).toEqual([]);
  expect(h.timers.pending()).toEqual([]);
  expect(agent.relogins).toEqual([]);
  expect(agent.bugs).toEqual([]);
});

test("a departed primary's late deselection does not strand surviving subscribers", async () => {
  const h = harness();
  const selection = deferred<boolean>();
  const departed = subscription({ selected: () => selection.promise });
  const departedClient = h.hub.acquire(departed.input);
  const surviving = subscription();
  h.hub.acquire(surviving.input);
  departedClient.dispose();
  selection.resolve(false);
  await flush();
  expect(h.sockets.created).toHaveLength(1);
  expect(surviving.relogins).toEqual([]);
  expect(surviving.bugs).toEqual([]);
});

test("a departed primary's late missing credential does not stop surviving subscribers", async () => {
  const h = harness();
  const credential = deferred<string | undefined>();
  const departed = subscription({ credential: () => credential.promise });
  const departedClient = h.hub.acquire(departed.input);
  await flush();
  const surviving = subscription();
  h.hub.acquire(surviving.input);
  departedClient.dispose();
  credential.resolve(undefined);
  await flush();
  expect(h.sockets.created).toHaveLength(1);
  expect(surviving.relogins).toEqual([]);
  expect(surviving.bugs).toEqual([]);
});

test("a departed primary's late credential is never used for the shared socket", async () => {
  const h = harness();
  const credential = deferred<string | undefined>();
  const departed = subscription({ credential: () => credential.promise });
  const departedClient = h.hub.acquire(departed.input);
  await flush();
  const surviving = subscription();
  h.hub.acquire(surviving.input);
  departedClient.dispose();
  credential.resolve(DEPARTED_TOKEN);
  await flush();
  expect(h.sockets.created).toHaveLength(1);
  expect(h.sockets.created[0]!.input.bearer).toBe(TOKEN);
  expect(h.sockets.created[0]!.input.bearer).not.toBe(DEPARTED_TOKEN);
});

test("a departed primary's late seam failure does not stop surviving subscribers", async () => {
  const h = harness();
  const credential = deferred<string | undefined>();
  const departed = subscription({ credential: () => credential.promise });
  const departedClient = h.hub.acquire(departed.input);
  await flush();
  const surviving = subscription();
  h.hub.acquire(surviving.input);
  departedClient.dispose();
  credential.reject(new Error("departed seam"));
  await flush();
  expect(h.sockets.created).toHaveLength(1);
  expect(surviving.relogins).toEqual([]);
  expect(surviving.bugs).toEqual([]);
});

test("a departed primary's late reselect failure restarts restore with the survivor", async () => {
  const h = harness();
  const reselection = deferred<void>();
  const departed = subscription({ reselect: () => reselection.promise });
  const departedClient = h.hub.acquire(departed.input);
  await flush();
  const surviving = subscription();
  h.hub.acquire(surviving.input);
  const socket = h.sockets.created[0]!;
  socket.open();
  socket.emitClose({ code: 4410 });
  await flush();
  departedClient.dispose();
  reselection.reject(new Error("departed reselect"));
  await flush();
  expect(surviving.reselects()).toBe(1);
  expect(surviving.bugs).toEqual([]);
  expect(h.timers.pending()).toHaveLength(1);
  h.timers.next();
  await flush();
  expect(h.sockets.created).toHaveLength(2);
});

test("a joining subscriber waits for a pending reconnect backoff", async () => {
  const h = harness();
  const first = subscription();
  h.hub.acquire(first.input);
  await flush();
  h.sockets.created[0]!.emitClose({ code: 1006 });
  expect(h.timers.pending()).toHaveLength(1);
  const joining = subscription();
  h.hub.acquire(joining.input);
  await flush();
  expect(h.sockets.created).toHaveLength(1);
  h.timers.next();
  await flush();
  expect(h.sockets.created).toHaveLength(2);
});

test("the project path segment is percent-encoded", async () => {
  const h = harness();
  const agent = subscription({ project: "forge/team alpha" });
  h.hub.acquire(agent.input);
  await flush();
  expect(h.sockets.created[0]!.input.url).toBe(
    "wss://cloud.example.test/p/forge%2Fteam%20alpha/sync",
  );
});

test("an insecure private origin uses a ws socket url", async () => {
  const h = harness();
  const agent = subscription({ origin: "http://127.0.0.1:8080" });
  h.hub.acquire(agent.input);
  await flush();
  expect(h.sockets.created[0]!.input.url).toBe(
    "ws://127.0.0.1:8080/p/forge/sync",
  );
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

test("a stable connection that closes 4410 starts backoff again at the initial delay", async () => {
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
  h.sockets.created[1]!.emitClose({ code: 4410 });
  await flush();
  expect(agent.reselects()).toBe(1);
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

test("an unselected primary yields to a selected subscriber on the same entry", async () => {
  const h = harness();
  const unselected = subscription({ selected: () => false });
  const selected = subscription();
  h.hub.acquire(unselected.input);
  h.hub.acquire(selected.input);
  await flush();
  expect(h.sockets.created).toHaveLength(1);
  expect(unselected.relogins).toEqual([]);
  expect(selected.relogins).toEqual([]);
  expect(selected.bugs).toEqual([]);
});

test("disposing an idle unselected primary reconnects a remaining selected subscriber", async () => {
  const h = harness();
  let survivingSelected = false;
  const departing = subscription({ selected: () => false });
  const surviving = subscription({ selected: () => survivingSelected });
  const departingClient = h.hub.acquire(departing.input);
  h.hub.acquire(surviving.input);
  await flush();
  expect(h.sockets.created).toEqual([]);
  survivingSelected = true;
  departingClient.dispose();
  await flush();
  expect(h.sockets.created).toHaveLength(1);
});

test("subscribers with equivalent normalized endpoint URLs share one socket", async () => {
  const h = harness();
  const first = subscription({ origin: "https://cloud.example.test" });
  const second = subscription({ origin: "https://CLOUD.EXAMPLE.TEST:443/" });
  h.hub.acquire(first.input);
  h.hub.acquire(second.input);
  await flush();
  expect(h.sockets.created).toHaveLength(1);
  expect(h.sockets.created[0]!.input.url).toBe(
    "wss://cloud.example.test/p/forge/sync",
  );
});

const sentFrames = (socket: FakeSocket) =>
  socket.sent.map((text) => JSON.parse(text) as Record<string, unknown>);

test("synchronous socket open sends one hello and handles its inline reply once", async () => {
  const h = harness();
  const agent = subscription();
  const open = h.sockets.factory.open.bind(h.sockets.factory);
  h.sockets.factory.open = (input) => {
    const socket = open(input);
    const send = socket.send.bind(socket);
    socket.send = (data) => {
      send(data);
      input.events.frame(
        JSON.stringify({
          ...reply,
          type: "resync",
          epoch: "sha256:abc",
          head: 7,
        }),
      );
    };
    input.events.open();
    return socket;
  };
  h.hub.acquire(agent.input);
  await flush();
  expect(h.sockets.created).toHaveLength(1);
  expect(sentFrames(h.sockets.created[0]!)).toEqual([
    { type: "hello", epoch: "", head: 0 },
  ]);
  expect(agent.resyncs).toEqual(["resync"]);
});

test("hello is sent on open and reconnect hello carries the last applied position", async () => {
  const h = harness();
  const agent = subscription();
  h.hub.acquire(agent.input);
  await flush();
  const first = h.sockets.created[0]!;
  first.open();
  expect(sentFrames(first)).toEqual([{ type: "hello", epoch: "", head: 0 }]);
  first.frame(
    JSON.stringify({ ...reply, type: "ok", epoch: "sha256:abc", head: 7 }),
  );
  expect(agent.changes).toEqual([]);
  expect(agent.resyncs).toEqual([]);
  first.emitClose({ code: 1006 });
  h.timers.next();
  await flush();
  const second = h.sockets.created.at(-1)!;
  second.open();
  expect(sentFrames(second)).toEqual([
    { type: "hello", epoch: "sha256:abc", head: 7 },
  ]);
});

test("a subscriber hello hook overrides the tracked position on open", async () => {
  const h = harness();
  const agent = subscription({
    hello: () => ({ epoch: "sha256:replica", head: 3 }),
  });
  h.hub.acquire(agent.input);
  await flush();
  const socket = h.sockets.created[0]!;
  socket.open();
  expect(sentFrames(socket)).toEqual([
    { type: "hello", epoch: "sha256:replica", head: 3 },
  ]);
});

test("duplicate stale and out-of-order changed frames are applied only once", async () => {
  const h = harness();
  const agent = subscription();
  h.hub.acquire(agent.input);
  await flush();
  const socket = h.sockets.created[0]!;
  socket.open();
  const frame = (head: number, issues: string[]) =>
    JSON.stringify({ type: "changed", epoch: "sha256:abc", head, issues });
  socket.frame(frame(7, ["forge-1"]));
  socket.frame(frame(7, ["forge-1"]));
  socket.frame(frame(5, ["forge-9"]));
  socket.frame(
    JSON.stringify({
      type: "changed",
      epoch: "sha256:other",
      head: 99,
      issues: ["forge-2"],
    }),
  );
  expect(agent.changes).toEqual([
    { epoch: "sha256:abc", head: 7, issues: ["forge-1"] },
  ]);
  socket.frame(frame(9, ["forge-2"]));
  socket.frame(frame(8, ["forge-3"]));
  expect(agent.changes).toEqual([
    { epoch: "sha256:abc", head: 7, issues: ["forge-1"] },
    { epoch: "sha256:abc", head: 9, issues: ["forge-2"] },
  ]);
});

test("resync fires once per advance and a duplicate resync is ignored", async () => {
  const h = harness();
  const agent = subscription();
  h.hub.acquire(agent.input);
  await flush();
  const socket = h.sockets.created[0]!;
  socket.open();
  const resync = JSON.stringify({
    type: "resync",
    epoch: "sha256:abc",
    head: 20,
  });
  socket.frame(resync);
  socket.frame(resync);
  socket.frame(
    JSON.stringify({ type: "resync", epoch: "sha256:abc", head: 10 }),
  );
  expect(agent.resyncs).toEqual(["resync"]);
  expect(agent.changes).toEqual([]);
  socket.frame(
    JSON.stringify({
      type: "changed",
      epoch: "sha256:abc",
      head: 21,
      issues: ["forge-4"],
    }),
  );
  expect(agent.changes).toEqual([
    { epoch: "sha256:abc", head: 21, issues: ["forge-4"] },
  ]);
});

test("close 4410 clears the tracked position so the next hello starts empty", async () => {
  const h = harness();
  const agent = subscription();
  h.hub.acquire(agent.input);
  await flush();
  const first = h.sockets.created[0]!;
  first.open();
  first.frame(
    JSON.stringify({ ...reply, type: "ok", epoch: changed().epoch, head: 4 }),
  );
  first.frame(
    JSON.stringify({
      type: "changed",
      epoch: "sha256:abc",
      head: 7,
      issues: ["forge-1"],
    }),
  );
  first.emitClose({ code: 4410 });
  await flush();
  expect(agent.reselects()).toBe(1);
  h.timers.next();
  await flush();
  const second = h.sockets.created.at(-1)!;
  second.open();
  expect(sentFrames(second)).toEqual([{ type: "hello", epoch: "", head: 0 }]);
});

test("a live push ahead of the hello reply does not stale-drop the catch-up for the skipped range", async () => {
  const h = harness();
  const agent = subscription();
  h.hub.acquire(agent.input);
  await flush();
  const frame = (head: number, issues: string[]) =>
    JSON.stringify({ type: "changed", epoch: "sha256:abc", head, issues });
  const first = h.sockets.created[0]!;
  first.open();
  first.frame(
    JSON.stringify({ ...reply, type: "ok", epoch: changed().epoch, head: 4 }),
  );
  first.frame(frame(5, ["forge-5"]));
  first.emitClose({ code: 1006 });
  h.timers.next();
  await flush();
  const second = h.sockets.created.at(-1)!;
  second.open();
  expect(sentFrames(second)).toEqual([
    { type: "hello", epoch: "sha256:abc", head: 5 },
  ]);
  second.frame(frame(11, ["forge-11"]));
  second.frame(
    JSON.stringify({
      ...reply,
      type: "changed",
      ...changed(11),
      issues: [
        "forge-6",
        "forge-7",
        "forge-8",
        "forge-9",
        "forge-10",
        "forge-11",
      ],
    }),
  );
  second.frame(frame(12, ["forge-12"]));
  second.frame(frame(11, ["forge-11"]));
  expect(agent.changes).toEqual([
    { epoch: "sha256:abc", head: 5, issues: ["forge-5"] },
    { epoch: "sha256:abc", head: 11, issues: ["forge-11"] },
    {
      epoch: "sha256:abc",
      head: 11,
      issues: [
        "forge-6",
        "forge-7",
        "forge-8",
        "forge-9",
        "forge-10",
        "forge-11",
      ],
    },
    { epoch: "sha256:abc", head: 12, issues: ["forge-12"] },
  ]);
});

test("a hello hook position behind the tracked position still applies the catch-up reply at the tracked head", async () => {
  const h = harness();
  const hook: { value: { epoch: string; head: number } | undefined } = {
    value: undefined,
  };
  const agent = subscription({ hello: () => hook.value });
  h.hub.acquire(agent.input);
  await flush();
  const first = h.sockets.created[0]!;
  first.open();
  first.frame(
    JSON.stringify({ ...reply, type: "ok", epoch: changed().epoch, head: 4 }),
  );
  first.frame(
    JSON.stringify({
      type: "changed",
      epoch: "sha256:abc",
      head: 7,
      issues: ["forge-7"],
    }),
  );
  first.emitClose({ code: 1006 });
  h.timers.next();
  await flush();
  hook.value = { epoch: "sha256:abc", head: 3 };
  const second = h.sockets.created.at(-1)!;
  second.open();
  expect(sentFrames(second)).toEqual([
    { type: "hello", epoch: "sha256:abc", head: 3 },
  ]);
  second.frame(
    JSON.stringify({
      type: "changed",
      epoch: "sha256:abc",
      head: 7,
      issues: ["forge-4", "forge-5", "forge-6", "forge-7"],
    }),
  );
  second.frame(
    JSON.stringify({
      type: "changed",
      epoch: "sha256:abc",
      head: 8,
      issues: ["forge-8"],
    }),
  );
  expect(agent.changes).toEqual([
    { epoch: "sha256:abc", head: 7, issues: ["forge-7"] },
    {
      epoch: "sha256:abc",
      head: 7,
      issues: ["forge-4", "forge-5", "forge-6", "forge-7"],
    },
    { epoch: "sha256:abc", head: 8, issues: ["forge-8"] },
  ]);
});

test("a hello hook with an empty epoch and a nonzero head is sent as the empty hello", async () => {
  const h = harness();
  const agent = subscription({ hello: () => ({ epoch: "", head: 5 }) });
  h.hub.acquire(agent.input);
  await flush();
  const socket = h.sockets.created[0]!;
  socket.open();
  expect(sentFrames(socket)).toEqual([{ type: "hello", epoch: "", head: 0 }]);
});

test("a hello send that throws closes the socket and schedules a reconnect", async () => {
  const h = harness();
  const agent = subscription();
  h.hub.acquire(agent.input);
  await flush();
  const socket = h.sockets.created[0]!;
  socket.send = () => {
    throw new Error("send failed");
  };
  socket.open();
  expect(socket.closeCalls).toBe(1);
  expect(h.timers.pending()).toHaveLength(1);
  expect(agent.bugs).toEqual([]);
  expect(agent.relogins).toEqual([]);
  h.timers.next();
  await flush();
  expect(h.sockets.created).toHaveLength(2);
});

test("an empty hello still applies its resync reply after a live push advances the position", async () => {
  const h = harness();
  const agent = subscription();
  h.hub.acquire(agent.input);
  await flush();
  const socket = h.sockets.created[0]!;
  socket.open();
  expect(sentFrames(socket)).toEqual([{ type: "hello", epoch: "", head: 0 }]);
  socket.frame(
    JSON.stringify({
      type: "changed",
      epoch: "sha256:abc",
      head: 11,
      issues: ["forge-11"],
    }),
  );
  const resync = JSON.stringify({
    type: "resync",
    epoch: "sha256:abc",
    head: 11,
  });
  socket.frame(resync);
  socket.frame(resync);
  socket.frame(
    JSON.stringify({
      type: "changed",
      epoch: "sha256:abc",
      head: 12,
      issues: ["forge-12"],
    }),
  );
  expect(agent.resyncs).toEqual(["resync"]);
  expect(agent.changes).toEqual([
    { epoch: "sha256:abc", head: 11, issues: ["forge-11"] },
    { epoch: "sha256:abc", head: 12, issues: ["forge-12"] },
  ]);
});

test("empty hello drops an older resync but retains the equal-head reply", async () => {
  const h = harness();
  const agent = subscription();
  h.hub.acquire(agent.input);
  await flush();
  const socket = h.sockets.created[0]!;
  socket.open();
  socket.frame(JSON.stringify({ type: "changed", ...changed(9) }));
  const reply = (head: number) =>
    JSON.stringify({ type: "resync", epoch: changed().epoch, head });
  socket.frame(reply(8));
  expect(agent.resyncs).toEqual([]);
  socket.frame(reply(9));
  expect(agent.resyncs).toEqual(["resync"]);
});

test("failed delivery reconnects from the last success and retries before later changes", async () => {
  const h = harness();
  const seen: number[] = [];
  h.hub.acquire(
    subscription({
      onChanged({ head }) {
        seen.push(head);
        if (seen.length === 2) throw new Error("delivery failed");
      },
    }).input,
  );
  const other = subscription();
  h.hub.acquire(other.input);
  await flush();
  const socket = h.sockets.created[0]!;
  socket.open();
  socket.frame(
    JSON.stringify({ ...reply, type: "ok", epoch: changed().epoch, head: 4 }),
  );
  const frame = (head: number) =>
    JSON.stringify({ type: "changed", ...changed(head) });
  socket.frame(frame(5));
  socket.frame(frame(6));
  socket.frame(frame(7));
  expect(other.changes).toEqual([changed(5), changed(6)]);
  expect(socket.closeCalls).toBe(1);
  h.timers.next();
  await flush();
  const retry = h.sockets.created[1]!;
  retry.open();
  expect(sentFrames(retry)).toEqual([
    { type: "hello", epoch: changed().epoch, head: 5 },
  ]);
  retry.frame(JSON.stringify({ ...reply, type: "changed", ...changed(6) }));
  expect(seen).toEqual([5, 6, 6]);
  retry.emitClose({ code: 1006 });
  h.timers.next();
  await flush();
  const next = h.sockets.created[2]!;
  next.open();
  expect(sentFrames(next)).toEqual([
    { type: "hello", epoch: changed().epoch, head: 6 },
  ]);
});

test("hello ignores skipped and empty hooks and covers the oldest eligible position", async () => {
  const h = harness();
  const calls: number[] = [];
  for (const head of [1, 0, 8, 4, 9]) {
    h.hub.acquire(
      subscription({
        selected: () => head !== 1,
        hello: () => {
          calls.push(head);
          return head === 0 ? undefined : changed(head);
        },
      }).input,
    );
  }
  await flush();
  const socket = h.sockets.created[0]!;
  socket.open();
  expect(calls).toEqual([0, 8, 4, 9]);
  expect(sentFrames(socket)).toEqual([
    { type: "hello", epoch: changed().epoch, head: 4 },
  ]);
});

async function sharedHello(...positions: (SyncSocketHello | undefined)[]) {
  const h = harness();
  for (const position of positions)
    h.hub.acquire(subscription({ hello: () => position }).input);
  await flush();
  const socket = h.sockets.created[0]!;
  socket.open();
  return sentFrames(socket);
}

test("an explicit empty hello wins in either subscriber order", async () => {
  const empty = { epoch: "", head: 0 };
  const expected = [{ type: "hello", ...empty }];
  expect(await sharedHello(empty, changed(7))).toEqual(expected);
  expect(await sharedHello(changed(7), empty)).toEqual(expected);
});

test("an undefined hello leaves the reported position intact", async () => {
  expect(await sharedHello(undefined, changed(7))).toEqual([
    { type: "hello", epoch: changed().epoch, head: 7 },
  ]);
});

test("shared hello uses the lower head within an epoch", async () => {
  expect(await sharedHello(changed(7), changed(3))).toEqual([
    { type: "hello", epoch: changed().epoch, head: 3 },
  ]);
});

test("shared hello stays empty after conflicting epochs", async () => {
  const other = { epoch: "sha256:other", head: 2 };
  expect(await sharedHello(changed(7), other, changed(3))).toEqual([
    { type: "hello", epoch: "", head: 0 },
  ]);
});

test("malformed ok and resync frames cannot settle hello or advance position", async () => {
  const h = harness();
  const agent = subscription();
  h.hub.acquire(agent.input);
  await flush();
  const socket = h.sockets.created[0]!;
  socket.open();
  for (const type of ["ok", "resync"]) {
    socket.frame(JSON.stringify({ type, epoch: "", head: 99 }));
    socket.frame(JSON.stringify({ type, epoch: changed().epoch, head: 99.5 }));
  }
  expect(agent.resyncs).toEqual([]);
  socket.frame(JSON.stringify({ type: "changed", ...changed() }));
  socket.frame(
    JSON.stringify({ type: "resync", epoch: changed().epoch, head: 7 }),
  );
  expect(agent.changes).toEqual([changed()]);
  expect(agent.resyncs).toEqual(["resync"]);
});

test("a failed catch-up behind a live push retries the original hello even if the hook advances", async () => {
  const h = harness();
  let head = 5;
  const seen: number[] = [];
  h.hub.acquire(
    subscription({
      hello: () => changed(head),
      onChanged(change) {
        seen.push(change.head);
        if (seen.length === 2) throw new Error("catch-up failed");
        head = change.head;
      },
    }).input,
  );
  await flush();
  const first = h.sockets.created[0]!;
  first.open();
  first.frame(JSON.stringify({ type: "changed", ...changed(11) }));
  const catchUp = JSON.stringify({ ...reply, type: "changed", ...changed(10) });
  first.frame(catchUp);
  h.timers.next();
  await flush();
  const retry = h.sockets.created[1]!;
  retry.open();
  expect(sentFrames(retry)).toEqual([
    { type: "hello", epoch: changed().epoch, head: 5 },
  ]);
  retry.frame(catchUp);
  expect(seen).toEqual([11, 10, 10]);
});

async function pendingCatchUp(liveFirst = true) {
  const h = harness();
  const seen: number[] = [];
  h.hub.acquire(
    subscription({
      onChanged({ head }) {
        if (head === 12) throw new Error("delivery failed");
        seen.push(head);
      },
    }).input,
  );
  await flush();
  const first = h.sockets.created[0]!;
  first.open();
  first.frame(
    JSON.stringify({ ...reply, type: "ok", epoch: changed().epoch, head: 5 }),
  );
  const reconnect = async () => {
    h.timers.next();
    await flush();
    const socket = h.sockets.created.at(-1)!;
    socket.open();
    return socket;
  };
  first.emitClose({ code: 1006 });
  const socket = await reconnect();
  const hello = (head: number) => [
    { type: "hello", epoch: changed().epoch, head },
  ];
  expect(sentFrames(socket)).toEqual(hello(5));
  const push = (head: number) =>
    socket.frame(JSON.stringify({ type: "changed", ...changed(head) }));
  const catchUp = (last = true) =>
    socket.frame(
      JSON.stringify({
        type: "changed",
        ...changed(10),
        reply: "hello",
        last: last || undefined,
      }),
    );
  if (liveFirst) push(11);
  return { socket, seen, push, reconnect, hello, catchUp };
}

test("live 11 succeeds and live 12 fails before catch-up so the retry still starts at 5", async () => {
  const h = await pendingCatchUp();
  h.push(12);
  expect(h.seen).toEqual([11]);
  expect(sentFrames(await h.reconnect())).toEqual(h.hello(5));
});

test("catch-up through 10 after live 11 delivers both and resumes at the reply head", async () => {
  const h = await pendingCatchUp();
  h.catchUp();
  expect(h.seen).toEqual([11, 10]);
  h.socket.emitClose({ code: 1006 });
  expect(sentFrames(await h.reconnect())).toEqual(h.hello(10));
});

test("a delivery failure after an overtaken reply retries from the reply head", async () => {
  const h = await pendingCatchUp();
  h.catchUp();
  h.push(12);
  expect(h.seen).toEqual([11, 10]);
  expect(sentFrames(await h.reconnect())).toEqual(h.hello(10));
});

test("a delivery failure after catch-up retries from the last delivered head", async () => {
  const h = await pendingCatchUp(false);
  h.catchUp();
  h.push(11);
  h.push(12);
  expect(h.seen).toEqual([10, 11]);
  expect(sentFrames(await h.reconnect())).toEqual(h.hello(11));
});

test("ordinary catch-up followed by live pushes resumes at the latest head", async () => {
  const h = await pendingCatchUp(false);
  h.catchUp();
  h.push(11);
  h.push(13);
  expect(h.seen).toEqual([10, 11, 13]);
  h.socket.emitClose({ code: 1006 });
  expect(sentFrames(await h.reconnect())).toEqual(h.hello(13));
});

for (const complete of [false, true]) {
  test(`split hello acknowledges only the final frame (complete=${complete})`, async () => {
    const h = await pendingCatchUp(false);
    h.catchUp(false);
    if (complete) h.catchUp();
    expect(h.seen).toEqual(complete ? [10, 10] : [10]);
    h.socket.emitClose({ code: 1006 });
    expect(sentFrames(await h.reconnect())).toEqual(h.hello(complete ? 10 : 5));
  });
}

for (const [kind, marker, resume] of [
  ["unmarked", {}, 5],
  ["marked", reply, 10],
] as const) {
  test(`${kind} catch-up through 10 after live 11 delivers skipped issues and resumes at ${resume}`, async () => {
    const h = harness();
    const baseline = { epoch: changed().epoch, head: 5 };
    let initial = true;
    const agent = subscription({
      hello: () => (initial ? baseline : undefined),
    });
    h.hub.acquire(agent.input);
    await flush();
    const socket = h.sockets.created[0]!;
    socket.open();
    initial = false;
    expect(sentFrames(socket)).toEqual([{ type: "hello", ...baseline }]);
    const catchUp = { ...changed(10), issues: ["forge-6", "forge-10"] };
    socket.frame(JSON.stringify({ type: "changed", ...changed(11) }));
    socket.frame(JSON.stringify({ type: "changed", ...catchUp, ...marker }));
    expect(agent.changes).toEqual([changed(11), catchUp]);
    socket.emitClose({ code: 1006 });
    h.timers.next();
    await flush();
    const retry = h.sockets.created[1]!;
    retry.open();
    expect(sentFrames(retry)).toEqual([
      { type: "hello", epoch: baseline.epoch, head: resume },
    ]);
  });
}

test("an old server without markers leaves the original hello intact across live pushes", async () => {
  const h = await pendingCatchUp(false);
  h.push(6);
  h.push(11);
  expect(h.seen).toEqual([6, 11]);
  h.socket.emitClose({ code: 1006 });
  expect(sentFrames(await h.reconnect())).toEqual(h.hello(5));
});

for (const baseline of [
  { epoch: "", head: 0 },
  { epoch: changed().epoch, head: 5 },
]) {
  test(`failed resync at live head 11 retries the pending hello from head ${baseline.head}`, async () => {
    const h = harness();
    let initial = true;
    const agent = subscription({
      hello: () => (initial ? baseline : undefined),
      onResync() {
        throw new Error("refresh failed");
      },
    });
    h.hub.acquire(agent.input);
    await flush();
    const socket = h.sockets.created[0]!;
    socket.open();
    initial = false;
    socket.frame(JSON.stringify({ type: "changed", ...changed(11) }));
    expect(agent.changes).toEqual([changed(11)]);
    socket.frame(
      JSON.stringify({
        ...reply,
        type: "resync",
        epoch: changed().epoch,
        head: 11,
      }),
    );
    h.timers.next();
    await flush();
    const retry = h.sockets.created[1]!;
    retry.open();
    expect(sentFrames(retry)).toEqual([{ type: "hello", ...baseline }]);
  });
}

async function caughtUp() {
  const h = harness();
  const live: boolean[] = [];
  const agent = subscription({ onLive: (value) => live.push(value) });
  h.hub.acquire(agent.input);
  await flush();
  const socket = h.sockets.created[0]!;
  socket.open();
  expect(live).toEqual([]);
  socket.frame(
    JSON.stringify({ ...reply, type: "ok", epoch: changed().epoch, head: 7 }),
  );
  return { h, live, agent, socket };
}

test("a socket is live only between its hello reply and its close", async () => {
  const { h, live, socket } = await caughtUp();
  expect(live).toEqual([true]);
  socket.emitClose({ code: 1006 });
  expect(live).toEqual([true, false]);
  expect(h.timers.pending().map((task) => task.delayMs)).toEqual([10]);
});

test("a live socket that stops answering pings is closed and reconnected", async () => {
  const { h, live, socket } = await caughtUp();
  h.timers.next();
  expect(socket.sent.at(-1)).toBe("ping");
  socket.frame("pong");
  h.timers.next();
  expect(live).toEqual([true]);
  h.timers.next();
  expect(live).toEqual([true, false]);
  expect(socket.sent.filter((text) => text === "ping")).toHaveLength(2);
  expect(socket.closeCalls).toBe(1);
  expect(h.timers.pending().map((task) => task.delayMs)).toEqual([10]);
});

test("a live frame that cannot be applied asks for a resync instead of being lost", async () => {
  const { agent, socket } = await caughtUp();
  socket.frame("pong");
  socket.frame(JSON.stringify({ type: "changed", ...changed(8) }));
  expect(agent.resyncs).toEqual([]);
  socket.frame(
    JSON.stringify({ type: "changed", ...changed(8), issues: ["forge-2"] }),
  );
  socket.frame("not-json");
  expect(agent.changes).toEqual([changed(8)]);
  expect(agent.resyncs).toEqual(["resync", "resync"]);
});

for (const type of ["ok", "resync"]) {
  test(`${type} after live head 11 clears the empty hello and resumes at 11`, async () => {
    const h = harness();
    const agent = subscription();
    h.hub.acquire(agent.input);
    await flush();
    const socket = h.sockets.created[0]!;
    socket.open();
    socket.frame(JSON.stringify({ type: "changed", ...changed(11) }));
    expect(agent.changes).toEqual([changed(11)]);
    socket.frame(
      JSON.stringify({ ...reply, type, epoch: changed().epoch, head: 11 }),
    );
    expect(agent.resyncs).toEqual(type === "resync" ? ["resync"] : []);
    socket.emitClose({ code: 1006 });
    h.timers.next();
    await flush();
    const next = h.sockets.created[1]!;
    next.open();
    expect(sentFrames(next)).toEqual([
      { type: "hello", epoch: changed().epoch, head: 11 },
    ]);
  });
}

const invalid = { code: 1006, refusal: { status: 401, code: "AUTH_INVALID" } };

async function afterDisconnect(nextToken = TOKEN) {
  const h = harness();
  const statuses: unknown[] = [];
  let token = TOKEN;
  const agent = subscription({
    credential: () => token,
    onLive: (...args) => {
      statuses.push(args);
    },
  });
  const client = h.hub.acquire(agent.input);
  await flush();
  const first = h.sockets.created[0]!;
  first.open();
  first.frame(JSON.stringify({ type: "ok", epoch: "a", head: 1, ...reply }));
  token = nextToken;
  first.emitClose({ code: 1006 });
  h.timers.next();
  await flush();
  return {
    ...h,
    agent,
    client,
    statuses,
    latest: () => h.sockets.created.at(-1)!,
  };
}

test("two invalid reconnects report growing waits then resume live sync", async () => {
  const h = await afterDisconnect();
  for (const delayMs of [20, 40]) {
    h.latest().emitClose(invalid);
    expect(h.agent.relogins).toEqual([]);
    expect(h.statuses.at(-1)).toEqual([false, { state: "retrying", delayMs }]);
    expect(Math.min(...h.timers.pending().map((t) => t.delayMs))).toBe(delayMs);
    h.advance(delayMs);
    h.timers.next();
    await flush();
  }
  h.latest().open();
  h.latest().frame(
    JSON.stringify({ type: "ok", epoch: "a", head: 2, ...reply }),
  );
  expect(h.statuses.at(-1)).toEqual([true]);
  expect(h.agent.relogins).toEqual([]);
  h.client.dispose();
  expect(h.timers.pending()).toEqual([]);
}, 3000);

test("persistent invalid reconnects prompt after three retries", async () => {
  const h = await afterDisconnect();
  for (const delay of [20, 40, 80]) {
    h.latest().emitClose(invalid);
    expect(h.agent.relogins).toEqual([]);
    h.advance(delay);
    h.timers.next();
    await flush();
  }
  h.latest().emitClose(invalid);
  expect(h.agent.relogins).toEqual(["refused"]);
  expect(h.timers.pending()).toEqual([]);
}, 3000);

test("invalid retry deadline closes a stalled reconnect", async () => {
  const h = await afterDisconnect();
  h.latest().emitClose(invalid);
  h.timers.next();
  await flush();
  expect(h.timers.pending().map((t) => t.delayMs)).toEqual([30000]);
  h.advance(30000);
  h.timers.next();
  expect(h.latest().closeCalls).toBe(1);
  expect(h.agent.relogins).toEqual(["refused"]);
  expect(h.timers.pending()).toEqual([]);
}, 3000);

for (const close of [
  { code: 4401 },
  { code: 4403 },
  ...["AUTH_REVOKED", "AUTH_EXPIRED"].map((code) => ({
    code: 1006,
    refusal: { status: 401, code },
  })),
]) {
  test(`terminal reconnect ${JSON.stringify(close)} stops immediately`, async () => {
    const h = await afterDisconnect();
    h.latest().emitClose(close);
    expect(h.agent.relogins).toHaveLength(1);
    expect(h.timers.pending()).toEqual([]);
  }, 3000);
}

test("invalid first connection or changed login never retries", async () => {
  const h = harness();
  const agent = subscription();
  h.hub.acquire(agent.input);
  await flush();
  h.sockets.created[0]!.emitClose(invalid);
  expect(agent.relogins).toEqual(["refused"]);
  expect(h.timers.pending()).toEqual([]);
  const changedLogin = await afterDisconnect(DEPARTED_TOKEN);
  changedLogin.latest().emitClose(invalid);
  expect(changedLogin.agent.relogins).toEqual(["refused"]);
  expect(changedLogin.timers.pending()).toEqual([]);
}, 3000);

test("disposing during an invalid retry cancels all pending work", async () => {
  const h = await afterDisconnect();
  h.latest().emitClose(invalid);
  const waiting = h.timers.pending();
  expect(waiting.length).toBeGreaterThan(0);
  h.client.dispose();
  expect(h.timers.pending()).toEqual([]);
  for (const task of waiting) task.callback();
  await flush();
  expect(h.sockets.created).toHaveLength(2);
  expect(h.agent.relogins).toEqual([]);
}, 3000);
