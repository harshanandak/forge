import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { request } from "node:http";
import { connect, Socket } from "node:net";
import { expect, test } from "bun:test";
import type { ProjectHandle } from "../../src/serve/project-store.ts";
import type { DeviceTokenIssuer } from "../../src/serve/tokens.ts";
import type { ServeTimers } from "../../src/serve/server.ts";
import type {
  WsServerPort,
  WsServerSocket,
} from "../../src/ports/ws-server.ts";
import { makeDatabase, makeOpener, type TestDatabase } from "./support.ts";

const { ProjectStore } = (await import(
  new URL("../../dist/src/serve/project-store.js", import.meta.url).href
)) as typeof import("../../src/serve/project-store.ts");
const { Registry } = (await import(
  new URL("../../dist/src/serve/registry.js", import.meta.url).href
)) as typeof import("../../src/serve/registry.ts");
const { createServeServer } = (await import(
  new URL("../../dist/src/serve/server.js", import.meta.url).href
)) as typeof import("../../src/serve/server.ts");
const { createWsServerPort } = (await import(
  new URL("../../dist/src/adapters/ws-server/index.js", import.meta.url).href
)) as typeof import("../../src/adapters/ws-server/index.ts");
const { createServeV3Host } = (await import(
  new URL("../../dist/src/assembly/serve/commands.js", import.meta.url).href
)) as typeof import("../../src/assembly/serve/commands.ts");

interface ClientEvent {
  readonly data?: unknown;
  readonly code?: number;
  readonly reason?: string;
}

interface ClientSocket {
  readonly readyState: number;
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: ClientEvent) => void,
  ): void;
}

interface WsClient {
  readonly messages: string[];
  readonly opened: Promise<void>;
  readonly closed: Promise<{ readonly code: number; readonly reason: string }>;
  send(data: string | ArrayBuffer): void;
  close(): void;
  waitFor(predicate: (text: string) => boolean, label: string): Promise<string>;
  waitForFrame(
    predicate: (frame: Record<string, unknown>) => boolean,
    label: string,
  ): Promise<Record<string, unknown>>;
}

interface Harness {
  readonly tokens: DeviceTokenIssuer;
  readonly url: string;
  readonly wsUrl: string;
  readonly wsUrl2: string;
  readonly adminToken: string;
  readonly sync: Awaited<ReturnType<typeof createServeV3Host>>["sync"];
  projectHandle(): Promise<ProjectHandle>;
  handlerCalls(): number;
  closeDatabase(path: string): void;
  close(): Promise<void>;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolveWait) => setTimeout(resolveWait, ms));

function connectClient(url: string, token?: string): WsClient {
  const Ctor = globalThis.WebSocket as unknown as new (
    target: string,
    options?: { headers?: Record<string, string> },
  ) => ClientSocket;
  const socket =
    token === undefined
      ? new Ctor(url)
      : new Ctor(url, { headers: { authorization: `Bearer ${token}` } });
  const messages: string[] = [];
  const waiters: {
    predicate: (text: string) => boolean;
    resolveWait: (text: string) => void;
  }[] = [];
  let resolveClosed: (value: { code: number; reason: string }) => void = () =>
    undefined;
  const closed = new Promise<{ code: number; reason: string }>(
    (resolveClose) => {
      resolveClosed = resolveClose;
    },
  );
  let opened = false;
  let resolveOpened: () => void = () => undefined;
  const openedPromise = new Promise<void>((resolveOpen) => {
    resolveOpened = resolveOpen;
  });
  socket.addEventListener("open", () => {
    opened = true;
    resolveOpened();
  });
  socket.addEventListener("message", (event) => {
    const text = String(event.data);
    messages.push(text);
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      const waiter = waiters[index]!;
      if (waiter.predicate(text)) {
        waiters.splice(index, 1);
        waiter.resolveWait(text);
      }
    }
  });
  socket.addEventListener("close", (event) => {
    resolveClosed({ code: event.code ?? 1006, reason: event.reason ?? "" });
  });
  socket.addEventListener("error", () => undefined);
  const waitFor = (predicate: (text: string) => boolean, label: string) => {
    const seen = messages.find(predicate);
    if (seen !== undefined) return Promise.resolve(seen);
    return new Promise<string>((resolveWait, rejectWait) => {
      const waiter = { predicate, resolveWait };
      waiters.push(waiter);
      void sleep(5_000).then(() => {
        const index = waiters.indexOf(waiter);
        if (index < 0) return;
        waiters.splice(index, 1);
        rejectWait(
          new Error(
            `timed out waiting for ${label}; messages=${JSON.stringify(messages)}`,
          ),
        );
      });
    });
  };
  return {
    messages,
    opened: openedPromise,
    closed,
    send(data: string | ArrayBuffer) {
      if (!opened) throw new Error("client socket is not open yet");
      socket.send(data);
    },
    close() {
      try {
        socket.close();
      } catch {
        return;
      }
    },
    waitFor,
    async waitForFrame(predicate, label) {
      const text = await waitFor((candidate) => {
        try {
          const parsed: unknown = JSON.parse(candidate);
          return (
            typeof parsed === "object" &&
            parsed !== null &&
            predicate(parsed as Record<string, unknown>)
          );
        } catch {
          return false;
        }
      }, label);
      return JSON.parse(text) as Record<string, unknown>;
    },
  };
}

function upgradeStatus(
  url: string,
  headers: Record<string, string>,
): Promise<number> {
  return new Promise((resolveProbe, rejectProbe) => {
    const target = new URL(url);
    target.protocol = "http:";
    const probe = request(
      target,
      {
        method: "GET",
        headers: {
          connection: "upgrade",
          upgrade: "websocket",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
          ...headers,
        },
      },
      (response) => {
        response.resume();
        resolveProbe(response.statusCode ?? 0);
      },
    );
    probe.on("upgrade", () => {
      resolveProbe(101);
      probe.destroy();
    });
    probe.on("error", rejectProbe);
    probe.end();
  });
}

async function harness(options?: {
  events?: string[];
  tokenState?: Harness["sync"]["tokenState"];
  onClosed?: (code: number) => void;
  afterSend?: () => void;
  pushes?: Set<Parameters<Harness["sync"]["onPush"]>[0]>;
  timers?: ServeTimers;
  syncHeartbeatMs?: number;
  syncSocketCap?: number;
  testV3?: boolean;
}): Promise<Harness> {
  const registry = new Registry(makeDatabase());
  const adminToken = registry.init();
  registry.register("proj", "/data/proj.sqlite", 1);
  registry.register("proj2", "/data/proj2.sqlite", 1);
  const opener = makeOpener();
  const events = options?.events ?? [];
  const projects = new ProjectStore(registry, "/data", opener.open, (db) => {
    events.push("db:close");
    (db as TestDatabase).close();
  });
  const host = await createServeV3Host();
  const realPort = createWsServerPort({ maxPayload: 64 * 1024 });
  const sockets: WsServerPort = {
    handleUpgrade(upgrade, onSocket) {
      realPort.handleUpgrade(upgrade, (socket: WsServerSocket) => {
        onSocket({
          get readyState() {
            return socket.readyState;
          },
          send: (data) => {
            socket.send(data);
            options?.afterSend?.();
          },
          close: (code, reason) => socket.close(code, reason),
          terminate: () => socket.terminate(),
          ping: () => {
            events.push("socket:ping");
            socket.ping();
          },
          onMessage: (listener) => socket.onMessage(listener),
          onPong: (listener) => socket.onPong(listener),
          onClose: (listener) =>
            socket.onClose((code, reason) => {
              events.push("socket:close");
              options?.onClosed?.(code);
              listener(code, reason);
            }),
          onError: (listener) => socket.onError(listener),
        });
      });
    },
    close: () => realPort.close(),
  };
  let calls = 0;
  const server = createServeServer({
    registry,
    projects,
    handler: async (call) => {
      calls += 1;
      return host.handler(call);
    },
    tokens: host.tokens,
    sync: {
      ...host.sync,
      tokenState: options?.tokenState ?? host.sync.tokenState.bind(host.sync),
      onPush(listener) {
        options?.pushes?.add(listener);
        const remove = host.sync.onPush(listener);
        return () => {
          options?.pushes?.delete(listener);
          remove();
        };
      },
    },
    sockets,
    ...(options?.timers === undefined ? {} : { timers: options.timers }),
    ...(options?.syncHeartbeatMs === undefined
      ? {}
      : { syncHeartbeatMs: options.syncHeartbeatMs }),
    ...(options?.syncSocketCap === undefined
      ? {}
      : { syncSocketCap: options.syncSocketCap }),
    ...(options?.testV3 === undefined ? {} : { testV3: options.testV3 }),
    closeRegistry: () => undefined,
  });
  const { port } = await server.listen(0);
  return {
    url: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/p/proj/sync`,
    wsUrl2: `ws://127.0.0.1:${port}/p/proj2/sync`,
    adminToken,
    sync: host.sync,
    tokens: host.tokens,
    projectHandle: () => projects.open("proj"),
    handlerCalls: () => calls,
    closeDatabase: (path) => {
      const database = opener.byPath.get(path);
      if (database !== undefined) database.close();
    },
    close: () => server.close(),
  };
}

const post = (
  url: string,
  path: string,
  init?: { token?: string; body?: unknown; method?: string },
): Promise<Response> =>
  fetch(`${url}${path}`, {
    method: init?.method ?? "POST",
    headers: {
      "content-type": "application/json",
      ...(init?.token === undefined
        ? {}
        : { authorization: `Bearer ${init.token}` }),
    },
    ...(init?.method === "GET"
      ? {}
      : { body: JSON.stringify(init?.body ?? {}) }),
  });

const adminDevice = async (
  h: Harness,
  device = "laptop",
  session = "s1",
  project = "proj",
): Promise<{ id: string; token: string }> => {
  const response = await post(h.url, `/p/${project}/devices`, {
    token: h.adminToken,
    body: { device, session, ttlMs: 3_600_000 },
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    value: { id: string; token: string };
  };
  return body.value;
};

const command = async (
  h: Harness,
  token: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> => {
  const response = await post(h.url, "/p/proj/command", { token, body });
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
};

const createIssue = async (
  h: Harness,
  token: string,
  requestId: string,
  title = "Sync journey",
): Promise<string> => {
  const created = await command(h, token, {
    requestId,
    op: "issue.create",
    input: { title },
    context: { actor: { kind: "agent", id: "agent-1" } },
  });
  expect(created.status).toBe(200);
  return (created.body.result as { id: string }).id;
};

test("sync upgrade without a token and with bad tokens is refused before a socket exists", async () => {
  const h = await harness();
  const clients: WsClient[] = [];
  try {
    const provision = await post(h.url, "/p/proj/provision", {
      token: h.adminToken,
      body: {},
    });
    expect(provision.status).toBe(200);
    const device = await adminDevice(h);
    const callsBefore = h.handlerCalls();
    const httpUrl = h.wsUrl.replace("ws:", "http:");
    expect(await upgradeStatus(httpUrl, {})).toBe(401);
    expect(await upgradeStatus(httpUrl, { authorization: "Bearer junk" })).toBe(
      403,
    );
    expect(
      await upgradeStatus(httpUrl, {
        authorization: `Bearer fct_${"0".repeat(16)}.${"A".repeat(43)}`,
      }),
    ).toBe(401);
    const [id, secret] = device.token.split(".") as [string, string];
    const wrong = `${id}.${secret.startsWith("A") ? "B" : "A"}${secret.slice(1)}`;
    expect(
      await upgradeStatus(httpUrl, { authorization: `Bearer ${wrong}` }),
    ).toBe(401);
    expect(
      await upgradeStatus(`${httpUrl}?x=1`, {
        authorization: `Bearer ${device.token}`,
      }),
    ).toBe(400);
    expect(
      await upgradeStatus(httpUrl, {
        authorization: `Bearer ${device.token}`,
        origin: "https://fixture.example",
      }),
    ).toBe(403);
    expect(h.handlerCalls()).toBe(callsBefore);
    const client = connectClient(h.wsUrl, device.token);
    clients.push(client);
    await client.opened;
    expect(client.messages).toEqual([]);
    client.send("ping");
    expect(await client.waitFor((text) => text === "pong", "pong")).toBe(
      "pong",
    );
  } finally {
    for (const client of clients) client.close();
    await h.close();
  }
}, 30_000);

test("sync pushes changed issue ids and heads after committed appends and answers ping with pong", async () => {
  const h = await harness();
  const clients: WsClient[] = [];
  try {
    await post(h.url, "/p/proj/provision", { token: h.adminToken, body: {} });
    const device = await adminDevice(h);
    const client = connectClient(h.wsUrl, device.token);
    clients.push(client);
    await client.opened;
    client.send("ping");
    expect(await client.waitFor((text) => text === "pong", "pong")).toBe(
      "pong",
    );
    const issueId = await createIssue(h, device.token, "sync-push-1");
    const first = await client.waitForFrame(
      (frame) => frame.type === "changed",
      "first changed frame",
    );
    expect(first.issues).toEqual([issueId]);
    expect(first.epoch).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(Number.isSafeInteger(first.head)).toBeTrue();
    const commented = await command(h, device.token, {
      requestId: "sync-push-2",
      op: "issue.comment",
      input: { id: issueId, body: "A note" },
      context: { actor: { kind: "agent", id: "agent-1" } },
    });
    expect(commented.status).toBe(200);
    const second = await client.waitForFrame(
      (frame) =>
        frame.type === "changed" &&
        (frame.head as number) > (first.head as number),
      "second changed frame",
    );
    expect(second.issues).toEqual([issueId]);
    expect(second.head as number).toBeGreaterThan(first.head as number);
  } finally {
    for (const client of clients) client.close();
    await h.close();
  }
}, 30_000);

test("sync hello catches up a reconnected socket over the missed range", async () => {
  const h = await harness();
  const clients: WsClient[] = [];
  try {
    await post(h.url, "/p/proj/provision", { token: h.adminToken, body: {} });
    const device = await adminDevice(h);
    const first = connectClient(h.wsUrl, device.token);
    clients.push(first);
    await first.opened;
    const one = await createIssue(h, device.token, "sync-catchup-1", "One");
    const frame = await first.waitForFrame(
      (candidate) => candidate.type === "changed",
      "baseline changed frame",
    );
    const epoch = String(frame.epoch);
    const head = frame.head as number;
    first.close();
    await first.closed;
    const two = await createIssue(h, device.token, "sync-catchup-2", "Two");
    const commented = await command(h, device.token, {
      requestId: "sync-catchup-3",
      op: "issue.comment",
      input: { id: one, body: "Later" },
      context: { actor: { kind: "agent", id: "agent-1" } },
    });
    expect(commented.status).toBe(200);
    const second = connectClient(h.wsUrl, device.token);
    clients.push(second);
    await second.opened;
    second.send(JSON.stringify({ type: "hello", epoch, head }));
    const catchup = await second.waitForFrame(
      (candidate) =>
        candidate.type === "changed" && (candidate.head as number) > head,
      "catch-up changed frame",
    );
    expect(catchup).toMatchObject({ reply: "hello", last: true });
    expect(catchup.issues).toEqual([one, two]);
    expect(catchup.head as number).toBeGreaterThan(head);
    const three = await createIssue(h, device.token, "sync-catchup-4", "Three");
    const live = await second.waitForFrame(
      (candidate) =>
        candidate.type === "changed" &&
        Array.isArray(candidate.issues) &&
        candidate.issues.includes(three),
      "live changed frame after catch-up",
    );
    expect(live).not.toHaveProperty("reply");
    expect(live).not.toHaveProperty("last");
    expect(live.issues).toContain(three);
  } finally {
    for (const client of clients) client.close();
    await h.close();
  }
}, 30_000);

test("sync closes out-of-order, repeated and wrong-epoch hellos and inbound changed frames", async () => {
  const h = await harness();
  const clients: WsClient[] = [];
  try {
    await post(h.url, "/p/proj/provision", { token: h.adminToken, body: {} });
    const device = await adminDevice(h);
    const openClient = async (): Promise<WsClient> => {
      const client = connectClient(h.wsUrl, device.token);
      clients.push(client);
      await client.opened;
      return client;
    };
    const issueId = await createIssue(h, device.token, "sync-order-0");
    const probe = connectClient(h.wsUrl, device.token);
    clients.push(probe);
    await probe.opened;
    probe.send("ping");
    await probe.waitFor((text) => text === "pong", "probe pong");
    const pushed = await command(h, device.token, {
      requestId: "sync-order-1",
      op: "issue.comment",
      input: { id: issueId, body: "Baseline" },
      context: { actor: { kind: "agent", id: "agent-1" } },
    });
    expect(pushed.status).toBe(200);
    const frame = await probe.waitForFrame(
      (candidate) => candidate.type === "changed",
      "baseline frame for hello cases",
    );
    const epoch = String(frame.epoch);
    const head = frame.head as number;

    const future = await openClient();
    future.send(JSON.stringify({ type: "hello", epoch, head: head + 10 }));
    expect(await future.closed).toMatchObject({ code: 4400 });

    const current = await openClient();
    current.send(JSON.stringify({ type: "hello", epoch, head }));
    expect(
      await current.waitForFrame(
        (frame) => frame.type === "ok",
        "current hello",
      ),
    ).toEqual({ type: "ok", epoch, head, reply: "hello", last: true });
    current.send(JSON.stringify({ type: "hello", epoch, head }));
    expect(await current.closed).toMatchObject({ code: 4400 });

    const restored = await openClient();
    restored.send(
      JSON.stringify({
        type: "hello",
        epoch: `sha256:${"0".repeat(64)}`,
        head: 0,
      }),
    );
    expect(await restored.closed).toMatchObject({ code: 4410 });

    const changedInbound = await openClient();
    changedInbound.send(
      JSON.stringify({ type: "changed", epoch, head, issues: [issueId] }),
    );
    expect(await changedInbound.closed).toMatchObject({ code: 4400 });

    const oversize = await openClient();
    oversize.send("x".repeat(5_000));
    expect(await oversize.closed).toMatchObject({ code: 4400 });
  } finally {
    for (const client of clients) client.close();
    await h.close();
  }
}, 30_000);

test("revoking a token closes its sync socket with 4401 and a later frame gets no pong", async () => {
  const h = await harness();
  const clients: WsClient[] = [];
  try {
    await post(h.url, "/p/proj/provision", { token: h.adminToken, body: {} });
    const device = await adminDevice(h, "phone", "sp1");
    const client = connectClient(h.wsUrl, device.token);
    clients.push(client);
    await client.opened;
    client.send("ping");
    expect(await client.waitFor((text) => text === "pong", "pong")).toBe(
      "pong",
    );
    const revoked = await post(h.url, "/p/proj/revoke", {
      token: h.adminToken,
      body: { id: device.id },
    });
    expect(revoked.status).toBe(200);
    expect(await client.closed).toMatchObject({ code: 4401 });
    const before = client.messages.length;
    try {
      client.send("ping");
    } catch {
      expect(client.messages).toHaveLength(before);
    }
    await sleep(150);
    expect(client.messages.filter((text) => text === "pong")).toHaveLength(1);
  } finally {
    for (const client of clients) client.close();
    await h.close();
  }
}, 30_000);

test("shutdown closes sync sockets before project databases", async () => {
  const events: string[] = [];
  const h = await harness({ events });
  const clients: WsClient[] = [];
  try {
    await post(h.url, "/p/proj/provision", { token: h.adminToken, body: {} });
    const device = await adminDevice(h);
    const client = connectClient(h.wsUrl, device.token);
    clients.push(client);
    await client.opened;
    client.send("ping");
    await client.waitFor((text) => text === "pong", "pong");
    const closing = h.close();
    expect(await client.closed).toMatchObject({ code: 1001 });
    await closing;
    expect(events.indexOf("socket:close")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("socket:close")).toBeLessThan(
      events.indexOf("db:close"),
    );
  } finally {
    for (const client of clients) client.close();
    await h.close().catch(() => undefined);
  }
}, 30_000);

for (const path of ["change", "heartbeat", "incoming"]) {
  test(`a transient token read failure during ${path} closes before sending and the client catches up`, async () => {
    const { createSyncSocketHub } = (await import(
      new URL("../../dist/src/assembly/sync-socket-client.js", import.meta.url)
        .href
    )) as typeof import("../../src/assembly/sync-socket-client.ts");
    const { createNodeSyncSocketFactory } = (await import(
      new URL("../../dist/src/adapters/http/sync-socket.js", import.meta.url)
        .href
    )) as typeof import("../../src/adapters/http/sync-socket.ts");
    const closed = Promise.withResolvers<number>();
    const live = Promise.withResolvers<void>();
    const reconnect = Promise.withResolvers<() => void>();
    const changed = Promise.withResolvers<readonly string[]>();
    let tick: () => void = () => undefined;
    let ping: () => void = () => undefined;
    let fail = false;
    let sent = 0;
    const events: string[] = [];
    const h = await harness({
      events,
      timers: {
        setInterval(callback) {
          tick = callback;
          return { cancel: () => undefined, unref: () => undefined };
        },
        clearInterval: () => undefined,
      },
      tokenState(...args) {
        if (fail) {
          fail = false;
          throw new Error("busy");
        }
        return h.sync.tokenState(...args);
      },
      afterSend: () => {
        sent += 1;
      },
      onClosed: closed.resolve,
    });
    const hub = createSyncSocketHub({
      socketFactory: createNodeSyncSocketFactory(),
      timers: {
        set(callback, delay) {
          if (delay >= 10000) ping = callback;
          else reconnect.resolve(callback);
          return { cancel: () => undefined };
        },
      },
    });
    let client: ReturnType<typeof hub.acquire> | undefined;
    try {
      await post(h.url, "/p/proj/provision", { token: h.adminToken, body: {} });
      const device = await adminDevice(h);
      client = hub.acquire({
        origin: h.url,
        project: "proj",
        credential: () => device.token,
        selected: () => true,
        reselect: () => undefined,
        onLive: (ready) => {
          if (ready) live.resolve();
        },
        onChanged: (change) => changed.resolve(change.issues),
        onStop: (stop) => reconnect.reject(new Error(stop.kind)),
      });
      await live.promise;
      sent = 0;
      fail = true;
      if (path === "heartbeat") tick();
      if (path === "incoming") ping();
      const write = () =>
        createIssue(h, device.token, "sync-recover-1", "Recovered");
      const issue = path === "change" ? await write() : undefined;
      expect(await closed.promise).toBe(4411);
      expect(sent).toBe(0);
      expect(events).not.toContain("socket:ping");
      const missed = issue ?? (await write());
      (await reconnect.promise)();
      expect(await changed.promise).toEqual([missed]);
    } finally {
      client?.dispose();
      await h.close();
    }
  }, 30_000);
}

for (const state of ["revoked", "missing", "expired"] as const) {
  test(`a change for ${state} credentials closes without sending`, async () => {
    const h = await harness({ tokenState: () => state });
    try {
      await post(h.url, "/p/proj/provision", { token: h.adminToken, body: {} });
      const device = await adminDevice(h);
      const client = connectClient(h.wsUrl, device.token);
      await client.opened;
      await createIssue(h, device.token, "sync-denied-1", "Denied");
      expect(await client.closed).toMatchObject({
        code: state === "expired" ? 4403 : 4401,
      });
      expect(client.messages).toHaveLength(0);
    } finally {
      await h.close();
    }
  }, 30_000);
}

test("revocation after a queued frame stops the rest of a split push", async () => {
  const pushes = new Set<Parameters<Harness["sync"]["onPush"]>[0]>();
  let revoke: (() => void) | undefined;
  const h = await harness({ pushes, afterSend: () => revoke?.() });
  try {
    await post(h.url, "/p/proj/provision", { token: h.adminToken, body: {} });
    const device = await adminDevice(h);
    const client = connectClient(h.wsUrl, device.token);
    await client.opened;
    const { db, seal } = await h.projectHandle();
    const writer = await createServeV3Host();
    revoke = () => {
      revoke = undefined;
      writer.tokens.revoke(db, seal, device.id, Date.now());
    };
    for (const push of pushes)
      push({
        db,
        project: "proj",
        epoch: "epoch",
        head: 2,
        issues: Array.from({ length: 600 }, (_, i) => "proj-" + (i + 1)),
      });
    expect(
      await Promise.race([
        client.closed.then((event) => event.code),
        sleep(1000),
      ]),
    ).toBe(4401);
    expect(client.messages).toHaveLength(1);
  } finally {
    await h.close();
  }
  expect(pushes.size).toBe(0);
}, 30000);

test("idle sync sockets own no timers beyond the single sweep interval", async () => {
  let intervals = 0;
  let clears = 0;
  let unrefs = 0;
  const timers: ServeTimers = {
    setInterval(callback, delayMs) {
      intervals += 1;
      const timer = setInterval(callback, delayMs);
      return {
        cancel: () => clearInterval(timer),
        unref: () => {
          unrefs += 1;
          timer.unref();
        },
      };
    },
    clearInterval(handle) {
      clears += 1;
      handle.cancel();
    },
  };
  const h = await harness({ timers, syncHeartbeatMs: 60_000 });
  const clients: WsClient[] = [];
  try {
    await post(h.url, "/p/proj/provision", { token: h.adminToken, body: {} });
    const devices = [
      await adminDevice(h, "laptop", "s1"),
      await adminDevice(h, "tablet", "s2"),
      await adminDevice(h, "phone", "s3"),
    ];
    for (const device of devices) {
      const client = connectClient(h.wsUrl, device.token);
      clients.push(client);
    }
    for (const client of clients) await client.opened;
    expect(intervals).toBe(1);
    expect(unrefs).toBe(1);
    for (const client of clients) client.send("ping");
    for (const client of clients)
      expect(await client.waitFor((text) => text === "pong", "idle pong")).toBe(
        "pong",
      );
  } finally {
    for (const client of clients) client.close();
    await h.close();
  }
  expect(clears).toBe(1);
}, 30_000);

test("sync presence lists the connected device and the sweep drops expired entries", async () => {
  const h = await harness({ testV3: true });
  const clients: WsClient[] = [];
  try {
    await post(h.url, "/p/proj/test-v3", { token: h.adminToken, body: {} });
    const device = await adminDevice(h, "laptop", "s1");
    const client = connectClient(h.wsUrl, device.token);
    clients.push(client);
    await client.opened;
    const presenceResponse = await fetch(`${h.url}/p/proj/test-v3/presence`, {
      headers: { authorization: `Bearer ${h.adminToken}` },
    });
    expect(presenceResponse.status).toBe(200);
    const presenceBody = (await presenceResponse.json()) as {
      value: { device: string; session: string }[];
    };
    expect(
      presenceBody.value.some(
        (entry) => entry.device === "laptop" && entry.session === "s1",
      ),
    ).toBeTrue();
    const handle = await h.projectHandle();
    const touchedAt = Date.now();
    h.sync.touch(
      handle.db,
      handle.seal,
      { device: "ghost", session: "g1" },
      touchedAt,
    );
    expect(h.sync.sweep(handle.db, handle.seal, touchedAt + 121_000)).toBe(2);
    const afterSweep = await fetch(`${h.url}/p/proj/test-v3/presence`, {
      headers: { authorization: `Bearer ${h.adminToken}` },
    });
    const afterBody = (await afterSweep.json()) as {
      value: { device: string; session: string }[];
    };
    expect(afterBody.value).toEqual([]);
  } finally {
    for (const client of clients) client.close();
    await h.close();
  }
}, 30_000);

test("a throwing heartbeat sweep closes only its project sockets and still pings other projects", async () => {
  let tick: (() => void) | undefined;
  const timers: ServeTimers = {
    setInterval(callback) {
      tick = callback;
      return { cancel: () => undefined, unref: () => undefined };
    },
    clearInterval() {
      return;
    },
  };
  const events: string[] = [];
  const h = await harness({ events, timers, syncHeartbeatMs: 60_000 });
  const clients: WsClient[] = [];
  try {
    expect(
      (
        await post(h.url, "/p/proj/provision", {
          token: h.adminToken,
          body: {},
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await post(h.url, "/p/proj2/provision", {
          token: h.adminToken,
          body: {},
        })
      ).status,
    ).toBe(200);
    const badDevice = await adminDevice(h, "laptop", "s1", "proj");
    const goodDevice = await adminDevice(h, "tablet", "s2", "proj2");
    const bad = connectClient(h.wsUrl, badDevice.token);
    const good = connectClient(h.wsUrl2, goodDevice.token);
    clients.push(bad, good);
    await bad.opened;
    await good.opened;
    bad.send("ping");
    good.send("ping");
    await bad.waitFor((text) => text === "pong", "bad pong");
    await good.waitFor((text) => text === "pong", "good pong");
    h.closeDatabase("/data/proj.sqlite");
    expect(tick).toBeDefined();
    tick?.();
    const badClosed = await Promise.race([
      bad.closed,
      sleep(2_000).then(() => undefined),
    ]);
    expect(badClosed).toMatchObject({ code: 4411 });
    await sleep(150);
    expect(events).toContain("socket:ping");
    expect(good.messages.filter((text) => text === "pong")).toHaveLength(1);
  } finally {
    for (const client of clients) client.close();
    await h.close().catch(() => undefined);
  }
}, 30_000);

test("two servers with the same project name do not cross-deliver sync pushes", async () => {
  const first = await harness();
  const second = await harness();
  const clients: WsClient[] = [];
  try {
    for (const h of [first, second]) {
      expect(
        (
          await post(h.url, "/p/proj/provision", {
            token: h.adminToken,
            body: {},
          })
        ).status,
      ).toBe(200);
    }
    const firstDevice = await adminDevice(first);
    const secondDevice = await adminDevice(second, "tablet", "s2");
    const firstClient = connectClient(first.wsUrl, firstDevice.token);
    const secondClient = connectClient(second.wsUrl, secondDevice.token);
    clients.push(firstClient, secondClient);
    await firstClient.opened;
    await secondClient.opened;
    const issueId = await createIssue(
      first,
      firstDevice.token,
      "cross-server-1",
    );
    const frame = await firstClient.waitForFrame(
      (candidate) => candidate.type === "changed",
      "first server changed frame",
    );
    expect(frame.issues).toEqual([issueId]);
    await sleep(200);
    expect(
      secondClient.messages.filter((text) => text.includes('"changed"')),
    ).toEqual([]);
  } finally {
    for (const client of clients) client.close();
    await first.close().catch(() => undefined);
    await second.close().catch(() => undefined);
  }
}, 30_000);

test("sync rejects a binary ping frame with 4400 instead of answering pong", async () => {
  const h = await harness();
  const clients: WsClient[] = [];
  try {
    await post(h.url, "/p/proj/provision", { token: h.adminToken, body: {} });
    const device = await adminDevice(h);
    const client = connectClient(h.wsUrl, device.token);
    clients.push(client);
    await client.opened;
    client.send(new TextEncoder().encode("ping").buffer);
    const closed = await Promise.race([
      client.closed,
      sleep(2_000).then(() => undefined),
    ]);
    expect(closed).toMatchObject({ code: 4400 });
    expect(client.messages).toEqual([]);
  } finally {
    for (const client of clients) client.close();
    await h.close().catch(() => undefined);
  }
}, 30_000);

test("sync socket cap refusal on upgrade is 429", async () => {
  const h = await harness({ syncSocketCap: 1 });
  const clients: WsClient[] = [];
  try {
    await post(h.url, "/p/proj/provision", { token: h.adminToken, body: {} });
    const first = await adminDevice(h, "laptop", "s1");
    const second = await adminDevice(h, "tablet", "s2");
    const client = connectClient(h.wsUrl, first.token);
    clients.push(client);
    await client.opened;
    const httpUrl = h.wsUrl.replace("ws:", "http:");
    expect(
      await upgradeStatus(httpUrl, {
        authorization: `Bearer ${second.token}`,
      }),
    ).toBe(429);
  } finally {
    for (const client of clients) client.close();
    await h.close().catch(() => undefined);
  }
}, 30_000);

test("sync upgrade without a token on a project without a v3 root is 401", async () => {
  const h = await harness();
  try {
    const httpUrl = h.wsUrl2.replace("ws:", "http:");
    expect(await upgradeStatus(httpUrl, {})).toBe(401);
  } finally {
    await h.close().catch(() => undefined);
  }
}, 30_000);

test("a client reset during a refused sync upgrade write does not crash the server and healthz still answers", async () => {
  const h = await harness();
  const originalWrite: typeof Socket.prototype.write = Reflect.get(
    Socket.prototype,
    "write",
  );
  let capturedSocket: Socket | undefined;
  let releaseHeldWrite: () => void = () => undefined;
  let resolveCaptured: () => void = () => undefined;
  const captured = new Promise<void>((resolveCapturedPromise) => {
    resolveCaptured = resolveCapturedPromise;
  });
  const captureSocket = (socket: Socket): void => {
    capturedSocket = socket;
    resolveCaptured();
  };
  const held = new Promise<void>((resolveHeld) => {
    releaseHeldWrite = resolveHeld;
  });
  let armed = true;
  const patchedWrite: typeof Socket.prototype.write = function (
    this: Socket,
    data: Uint8Array | string,
    encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ) {
    const writeCallback =
      typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
    const encoding =
      typeof encodingOrCallback === "string" ? encodingOrCallback : undefined;
    const passThrough = (): boolean => {
      const args: unknown[] = [data];
      if (encoding !== undefined) args.push(encoding);
      if (writeCallback !== undefined) args.push(writeCallback);
      return Reflect.apply(originalWrite, this, args) as boolean;
    };
    const text =
      typeof data === "string" ? data : Buffer.from(data).toString("utf8");
    if (!armed || !text.startsWith("HTTP/1.1 401")) return passThrough();
    armed = false;
    captureSocket(this);
    void held.then(passThrough);
    return true;
  };
  Socket.prototype.write = patchedWrite;
  let resetThrew = false;
  try {
    const port = Number(new URL(h.url).port);
    const client = connect(port, "127.0.0.1");
    try {
      client.on("error", () => undefined);
      await Promise.race([
        new Promise<void>((resolveConnect) => {
          client.once("connect", () => resolveConnect());
        }),
        sleep(5_000).then(() => {
          throw new Error("upgrade client did not connect");
        }),
      ]);
      client.write(
        "GET /p/proj/sync HTTP/1.1\r\n" +
          `Host: 127.0.0.1:${port}\r\n` +
          "Connection: upgrade\r\n" +
          "Upgrade: websocket\r\n" +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
          "Sec-WebSocket-Version: 13\r\n\r\n",
      );
      await Promise.race([
        captured,
        sleep(5_000).then(() => {
          throw new Error("refused upgrade write was not held");
        }),
      ]);
      await sleep(25);
      client.destroy(new Error("client reset"));
      try {
        capturedSocket?.emit(
          "error",
          Object.assign(new Error("read ECONNRESET"), {
            code: "ECONNRESET",
          }),
        );
      } catch {
        resetThrew = true;
      }
    } finally {
      client.destroy();
    }
  } finally {
    releaseHeldWrite();
    Socket.prototype.write = originalWrite;
  }
  try {
    expect(resetThrew).toBeFalse();
    const health = await fetch(`${h.url}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });
  } finally {
    await h.close().catch(() => undefined);
  }
}, 30_000);

test("a presence touch failure on a sync frame terminates only that socket", async () => {
  const registry = new Registry(makeDatabase());
  registry.init();
  registry.register("proj", "/data/proj.sqlite", 1);
  const opener = makeOpener();
  const projects = new ProjectStore(
    registry,
    "/data",
    opener.open,
    undefined,
    () => Promise.resolve(makeDatabase()),
  );
  let failTouch = false;
  type FakeSync = Awaited<ReturnType<typeof createServeV3Host>>["sync"];
  const sync: FakeSync = {
    info: () => ({ epoch: `sha256:${"a".repeat(64)}`, head: 0 }),
    catchUp: () => ({
      kind: "current",
      epoch: `sha256:${"a".repeat(64)}`,
      head: 0,
    }),
    tokenState: () => "live",
    touch: () => {
      if (failTouch) throw new Error("presence store unavailable");
    },
    sweep: () => 0,
    rotateEpoch: () => undefined,
    onPush: () => () => undefined,
    onRevoke: () => () => undefined,
  };
  const tokens: DeviceTokenIssuer = {
    wellFormed: () => true,
    issue: () => Promise.reject(new Error("unused")),
    revoke: () => ({ id: "t1" }),
    authorize: () =>
      Promise.resolve({
        tokenId: "t1",
        device: "laptop",
        session: "s1",
        expiresAt: Date.now() + 3_600_000,
      }),
  };
  let messageListener: ((data: unknown, isBinary: boolean) => void) | undefined;
  let closeListener: ((code: number, reason: string) => void) | undefined;
  let resolveRegistered: () => void = () => undefined;
  const registered = new Promise<void>((resolveRegister) => {
    resolveRegistered = resolveRegister;
  });
  const sent: string[] = [];
  let terminated = false;
  const fakeSocket: WsServerSocket = {
    readyState: 1,
    send: (data) => {
      sent.push(String(data));
    },
    close: (code, reason) => {
      closeListener?.(code ?? 1000, reason ?? "");
    },
    terminate: () => {
      terminated = true;
      closeListener?.(1006, "");
    },
    ping: () => undefined,
    onMessage: (listener) => {
      messageListener = listener;
    },
    onPong: () => undefined,
    onClose: (listener) => {
      closeListener = listener;
    },
    onError: () => undefined,
  };
  const sockets: WsServerPort = {
    handleUpgrade: (upgrade, onSocket) => {
      onSocket(fakeSocket);
      resolveRegistered();
      (upgrade.socket as { destroy?: () => void }).destroy?.();
    },
    close: () => Promise.resolve(),
  };
  const server = createServeServer({
    registry,
    projects,
    tokens,
    sync,
    sockets,
    closeRegistry: () => undefined,
  });
  const { port } = await server.listen(0);
  const probe = request(
    new URL(`http://127.0.0.1:${port}/p/proj/sync`),
    {
      method: "GET",
      headers: {
        connection: "upgrade",
        upgrade: "websocket",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
        authorization: "Bearer probe-token",
      },
    },
    (response) => {
      response.resume();
    },
  );
  probe.on("error", () => undefined);
  probe.end();
  try {
    await Promise.race([
      registered,
      sleep(5_000).then(() => {
        throw new Error("socket was not registered");
      }),
    ]);
    failTouch = true;
    expect(() => messageListener?.("ping", false)).not.toThrow();
    expect(terminated).toBeTrue();
    expect(sent).toContain("pong");
  } finally {
    probe.destroy();
    await server.close().catch(() => undefined);
  }
}, 30_000);

test("a clock failure on a sync frame terminates only that socket", async () => {
  const registry = new Registry(makeDatabase());
  registry.init();
  registry.register("proj", "/data/proj.sqlite", 1);
  const opener = makeOpener();
  const projects = new ProjectStore(
    registry,
    "/data",
    opener.open,
    undefined,
    () => Promise.resolve(makeDatabase()),
  );
  let failNow = false;
  type FakeSync = Awaited<ReturnType<typeof createServeV3Host>>["sync"];
  const sync: FakeSync = {
    info: () => ({ epoch: `sha256:${"a".repeat(64)}`, head: 0 }),
    catchUp: () => ({
      kind: "current",
      epoch: `sha256:${"a".repeat(64)}`,
      head: 0,
    }),
    tokenState: () => "live",
    touch: () => undefined,
    sweep: () => 0,
    rotateEpoch: () => undefined,
    onPush: () => () => undefined,
    onRevoke: () => () => undefined,
  };
  const tokens: DeviceTokenIssuer = {
    wellFormed: () => true,
    issue: () => Promise.reject(new Error("unused")),
    revoke: () => ({ id: "t1" }),
    authorize: () =>
      Promise.resolve({
        tokenId: "t1",
        device: "laptop",
        session: "s1",
        expiresAt: Date.now() + 3_600_000,
      }),
  };
  let messageListener: ((data: unknown, isBinary: boolean) => void) | undefined;
  let closeListener: ((code: number, reason: string) => void) | undefined;
  let resolveRegistered: () => void = () => undefined;
  const registered = new Promise<void>((resolveRegister) => {
    resolveRegistered = resolveRegister;
  });
  let terminated = false;
  const fakeSocket: WsServerSocket = {
    readyState: 1,
    send: () => undefined,
    close: (code, reason) => {
      closeListener?.(code ?? 1000, reason ?? "");
    },
    terminate: () => {
      terminated = true;
      closeListener?.(1006, "");
    },
    ping: () => undefined,
    onMessage: (listener) => {
      messageListener = listener;
    },
    onPong: () => undefined,
    onClose: (listener) => {
      closeListener = listener;
    },
    onError: () => undefined,
  };
  const sockets: WsServerPort = {
    handleUpgrade: (upgrade, onSocket) => {
      onSocket(fakeSocket);
      resolveRegistered();
      (upgrade.socket as { destroy?: () => void }).destroy?.();
    },
    close: () => Promise.resolve(),
  };
  const server = createServeServer({
    registry,
    projects,
    tokens,
    sync,
    sockets,
    now: () => {
      if (failNow) throw new Error("clock unavailable");
      return Date.now();
    },
    closeRegistry: () => undefined,
  });
  const { port } = await server.listen(0);
  const probe = request(
    new URL(`http://127.0.0.1:${port}/p/proj/sync`),
    {
      method: "GET",
      headers: {
        connection: "upgrade",
        upgrade: "websocket",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
        authorization: "Bearer probe-token",
      },
    },
    (response) => {
      response.resume();
    },
  );
  probe.on("error", () => undefined);
  probe.end();
  try {
    await Promise.race([
      registered,
      sleep(5_000).then(() => {
        throw new Error("socket was not registered");
      }),
    ]);
    failNow = true;
    expect(() => messageListener?.("ping", false)).not.toThrow();
    expect(terminated).toBeTrue();
  } finally {
    probe.destroy();
    await server.close().catch(() => undefined);
  }
}, 30_000);

test("a replacement socket stays registered when the old socket closes inline", async () => {
  const registry = new Registry(makeDatabase());
  registry.init();
  registry.register("proj", "/data/proj.sqlite", 1);
  const opener = makeOpener();
  const projects = new ProjectStore(
    registry,
    "/data",
    opener.open,
    undefined,
    () => Promise.resolve(makeDatabase()),
  );
  type FakeSync = Awaited<ReturnType<typeof createServeV3Host>>["sync"];
  type PushListener = Parameters<FakeSync["onPush"]>[0];
  let pushListener: PushListener | undefined;
  const sync: FakeSync = {
    info: () => ({ epoch: `sha256:${"a".repeat(64)}`, head: 0 }),
    catchUp: () => ({
      kind: "current",
      epoch: `sha256:${"a".repeat(64)}`,
      head: 0,
    }),
    tokenState: () => "live",
    touch: () => undefined,
    sweep: () => 0,
    rotateEpoch: () => undefined,
    onPush: (listener) => {
      pushListener = listener;
      return () => undefined;
    },
    onRevoke: () => () => undefined,
  };
  const tokens: DeviceTokenIssuer = {
    wellFormed: () => true,
    issue: () => Promise.reject(new Error("unused")),
    revoke: () => ({ id: "t1" }),
    authorize: () =>
      Promise.resolve({
        tokenId: "t1",
        device: "laptop",
        session: "s1",
        expiresAt: Date.now() + 3_600_000,
      }),
  };
  interface FakePeer {
    readonly sent: string[];
    closeListener?: (code: number, reason: string) => void;
  }
  const peers: FakePeer[] = [];
  const registeredResolvers: (() => void)[] = [];
  const sockets: WsServerPort = {
    handleUpgrade: (upgrade, onSocket) => {
      const peer: FakePeer = { sent: [] };
      peers.push(peer);
      const socket: WsServerSocket = {
        readyState: 1,
        send: (data) => {
          peer.sent.push(String(data));
        },
        close: (code, reason) => {
          peer.closeListener?.(code ?? 1000, reason ?? "");
        },
        terminate: () => {
          peer.closeListener?.(1006, "");
        },
        ping: () => undefined,
        onMessage: () => undefined,
        onPong: () => undefined,
        onClose: (listener) => {
          peer.closeListener = listener;
        },
        onError: () => undefined,
      };
      onSocket(socket);
      registeredResolvers.shift()?.();
      (upgrade.socket as { destroy?: () => void }).destroy?.();
    },
    close: () => Promise.resolve(),
  };
  const server = createServeServer({
    registry,
    projects,
    tokens,
    sync,
    sockets,
    closeRegistry: () => undefined,
  });
  const { port } = await server.listen(0);
  const probes: ReturnType<typeof request>[] = [];
  const connect = async (): Promise<void> => {
    const registered = new Promise<void>((resolveRegister) => {
      registeredResolvers.push(resolveRegister);
    });
    const probe = request(
      new URL(`http://127.0.0.1:${port}/p/proj/sync`),
      {
        method: "GET",
        headers: {
          connection: "upgrade",
          upgrade: "websocket",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
          authorization: "Bearer probe-token",
        },
      },
      (response) => {
        response.resume();
      },
    );
    probe.on("error", () => undefined);
    probe.end();
    probes.push(probe);
    await Promise.race([
      registered,
      sleep(5_000).then(() => {
        throw new Error("socket was not registered");
      }),
    ]);
  };
  try {
    await connect();
    await connect();
    expect(peers).toHaveLength(2);
    const handle = await projects.open("proj");
    expect(pushListener).toBeDefined();
    pushListener?.({
      project: "proj",
      db: handle.db,
      epoch: `sha256:${"a".repeat(64)}`,
      head: 1,
      issues: ["proj-1"],
    });
    expect(
      peers[1]?.sent.some((text) => text.includes('"changed"')),
    ).toBeTrue();
  } finally {
    for (const probe of probes) probe.destroy();
    await server.close().catch(() => undefined);
  }
}, 30_000);

test("renewal replaces the old bearer socket with 4409", async () => {
  const h = await harness();
  const clients: WsClient[] = [];
  try {
    const { db, seal } = await h.projectHandle();
    const keys = generateKeyPairSync("ed25519");
    const time = Date.now();
    const device = await h.tokens.issue(
      db,
      seal,
      {
        device: "phone",
        session: "one",
        ttlMs: 600000,
        publicKey: keys.publicKey.export({ format: "jwk" }).x!,
      },
      time,
    );
    const client = connectClient(h.wsUrl, device.token);
    clients.push(client);
    await client.opened;
    const hash = createHash("sha256")
      .update(device.token.split(".")[1]!)
      .digest("hex");
    const newHash = "b".repeat(64);
    const signature = sign(
      null,
      Buffer.from(
        JSON.stringify([
          "forge/serve/token-renew/v1",
          "proj",
          device.id,
          hash,
          newHash,
          time,
        ]),
      ),
      keys.privateKey,
    ).toString("base64url");
    const init = { token: device.token, body: { time, newHash, signature } };
    const response = await post(h.url, "/p/proj/token/renew", init);
    expect(response.status).toBe(200);
    expect(await client.closed).toMatchObject({ code: 4409 });
    expect((await post(h.url, "/p/proj/token/renew", init)).status).toBe(401);
  } finally {
    for (const client of clients) client.close();
    await h.close();
  }
}, 30000);
