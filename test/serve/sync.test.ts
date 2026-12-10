import { createServer } from "node:http";
import { expect, test } from "bun:test";
import {
  createV3Host,
  recordPush,
  type SyncPush,
  type SyncRevoke,
} from "../../cloud/src/serve-bridge.ts";
import { createWsServerPort } from "../../src/adapters/ws-server/index.ts";
import {
  changedFrames,
  parseSyncFrame,
  SYNC_FRAME_BYTES,
} from "../../src/serve/sync.ts";
import { makeDatabase } from "./support.ts";

test("sync frame parser accepts ping text and hello frames in string, buffer and arraybuffer forms", () => {
  expect(parseSyncFrame("ping")).toEqual({ kind: "ping" });
  expect(parseSyncFrame(Buffer.from("ping"))).toEqual({ kind: "ping" });
  expect(parseSyncFrame(new TextEncoder().encode("ping").buffer)).toEqual({
    kind: "ping",
  });
  const hello = JSON.stringify({
    type: "hello",
    epoch: `sha256:${"a".repeat(64)}`,
    head: 7,
  });
  expect(parseSyncFrame(hello)).toEqual({
    kind: "hello",
    epoch: `sha256:${"a".repeat(64)}`,
    head: 7,
  });
  expect(parseSyncFrame(Buffer.from(hello))).toMatchObject({ kind: "hello" });
}, 30_000);

test("sync frame parser closes bad, oversize, non-hello and malformed hello frames", () => {
  expect(parseSyncFrame("pong")).toEqual({ kind: "bad" });
  expect(parseSyncFrame("not-json")).toEqual({ kind: "bad" });
  expect(parseSyncFrame(42)).toEqual({ kind: "bad" });
  expect(parseSyncFrame(null)).toEqual({ kind: "bad" });
  expect(parseSyncFrame("x".repeat(SYNC_FRAME_BYTES + 1))).toEqual({
    kind: "bad",
  });
  const changedInbound = JSON.stringify({
    type: "changed",
    epoch: "e",
    head: 1,
    issues: ["proj-1"],
  });
  expect(parseSyncFrame(changedInbound)).toEqual({ kind: "bad" });
  const extraKey = JSON.stringify({
    type: "hello",
    epoch: "e",
    head: 1,
    extra: true,
  });
  expect(parseSyncFrame(extraKey)).toEqual({ kind: "bad" });
  const negativeHead = JSON.stringify({ type: "hello", epoch: "e", head: -1 });
  expect(parseSyncFrame(negativeHead)).toEqual({ kind: "bad" });
  const fractionalHead = JSON.stringify({
    type: "hello",
    epoch: "e",
    head: 1.5,
  });
  expect(parseSyncFrame(fractionalHead)).toEqual({ kind: "bad" });
  const longEpoch = JSON.stringify({
    type: "hello",
    epoch: "e".repeat(257),
    head: 1,
  });
  expect(parseSyncFrame(longEpoch)).toEqual({ kind: "bad" });
  const oversizeHello = JSON.stringify({
    type: "hello",
    epoch: "x".repeat(4_096),
    head: 0,
  });
  expect(parseSyncFrame(oversizeHello)).toEqual({ kind: "bad" });
}, 30_000);

test("changed frames stay within the frame byte bound and carry every issue once", () => {
  const issues = Array.from(
    { length: 800 },
    (_unused, index) => `proj-${index + 1}`,
  );
  const frames = changedFrames(`sha256:${"a".repeat(64)}`, 42, issues);
  expect(frames.length).toBeGreaterThan(1);
  const seen: string[] = [];
  for (const text of frames) {
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(
      SYNC_FRAME_BYTES,
    );
    const parsed = JSON.parse(text) as {
      type: string;
      epoch: string;
      head: number;
      issues: string[];
    };
    expect(parsed.type).toBe("changed");
    expect(parsed.head).toBe(42);
    seen.push(...parsed.issues);
  }
  expect(seen).toEqual(issues);
  expect(changedFrames("e", 0, [])).toHaveLength(1);
}, 30_000);

test("the ws server adapter upgrades, echoes messages, pings and closes through the port", async () => {
  const port = createWsServerPort({ maxPayload: 64 * 1024 });
  const server = createServer();
  const sockets: string[] = [];
  let pongSeen = false;
  server.on("upgrade", (request, socket, head) => {
    port.handleUpgrade({ request, socket, head }, (wsSocket) => {
      wsSocket.onMessage((data) => {
        sockets.push(String(data));
        wsSocket.send(`echo:${String(data)}`);
        wsSocket.ping();
      });
      wsSocket.onPong(() => {
        pongSeen = true;
      });
    });
  });
  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("adapter test server has no port");
  const Ctor = globalThis.WebSocket as unknown as new (
    target: string,
    options?: { headers?: Record<string, string> },
  ) => {
    close(): void;
    send(data: string): void;
    addEventListener(
      type: "open" | "message" | "close" | "error",
      listener: (event: { data?: unknown; code?: number }) => void,
    ): void;
  };
  const client = new Ctor(`ws://127.0.0.1:${address.port}/anything`, {
    headers: { authorization: "Bearer probe" },
  });
  try {
    const echoed = new Promise<string>((resolveEcho, rejectEcho) => {
      const timer = setTimeout(() => {
        rejectEcho(new Error("timed out waiting for adapter echo"));
      }, 5_000);
      client.addEventListener("message", (event) => {
        clearTimeout(timer);
        resolveEcho(String(event.data));
      });
      client.addEventListener("open", () => client.send("hello-adapter"));
    });
    expect(await echoed).toBe("echo:hello-adapter");
    for (let attempt = 0; attempt < 50 && !pongSeen; attempt += 1)
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    expect(pongSeen).toBeTrue();
    expect(sockets).toEqual(["hello-adapter"]);
  } finally {
    client.close();
    await port.close();
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    });
  }
}, 30_000);

test("bridge sync info, catch-up states, token states and presence sweep follow the v3 root", async () => {
  const host = createV3Host();
  const db = makeDatabase();
  const seal = "A".repeat(43);
  try {
    expect(host.sync.info(db, seal)).toBeUndefined();
    expect(host.sync.tokenState(db, seal, "0".repeat(16), 1_000)).toBe(
      "missing",
    );
    const issued = await host.tokens.issue(
      db,
      seal,
      { device: "laptop", session: "s1", ttlMs: 60_000 },
      1_000,
    );
    const info = host.sync.info(db, seal);
    expect(info).toBeDefined();
    expect(info?.epoch).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(info?.head).toBeGreaterThanOrEqual(0);
    expect(host.sync.tokenState(db, seal, issued.id, 2_000)).toBe("live");
    const head = info?.head ?? 0;
    const epoch = info?.epoch ?? "";
    expect(host.sync.catchUp(db, seal, "proj", { epoch, head })).toEqual({
      kind: "current",
      epoch,
      head,
    });
    expect(
      host.sync.catchUp(db, seal, "proj", { epoch: "", head: head + 5 }),
    ).toEqual({ kind: "bad-frame" });
    expect(
      host.sync.catchUp(db, seal, "proj", {
        epoch: `sha256:${"0".repeat(64)}`,
        head: 0,
      }),
    ).toEqual({ kind: "restored" });
    host.tokens.revoke(db, seal, issued.id, 3_000);
    expect(host.sync.tokenState(db, seal, issued.id, 4_000)).toBe("revoked");
    host.sync.touch(db, seal, { device: "laptop", session: "s1" }, 10_000);
    expect(host.sync.sweep(db, seal, 10_000 + 121_000)).toBe(1);
    expect(host.sync.sweep(db, seal, 10_000 + 121_000)).toBe(0);
  } finally {
    await host.close();
    db.close();
  }
}, 30_000);

test("two v3 hosts with the same project name do not cross-deliver pushes or revokes", async () => {
  const issuedAt = Date.now();
  const seal = "A".repeat(43);
  const hostA = createV3Host();
  const hostB = createV3Host();
  const dbA = makeDatabase();
  const dbB = makeDatabase();
  const pushesA: SyncPush[] = [];
  const pushesB: SyncPush[] = [];
  const revokesA: SyncRevoke[] = [];
  const revokesB: SyncRevoke[] = [];
  hostA.sync.onPush((push) => pushesA.push(push));
  hostB.sync.onPush((push) => pushesB.push(push));
  hostA.sync.onRevoke((revoke) => revokesA.push(revoke));
  hostB.sync.onRevoke((revoke) => revokesB.push(revoke));
  const createThrough = async (
    host: ReturnType<typeof createV3Host>,
    db: ReturnType<typeof makeDatabase>,
    requestId: string,
  ): Promise<string> => {
    const issued = await host.tokens.issue(
      db,
      seal,
      { device: "laptop", session: "s1", ttlMs: 3_600_000 },
      issuedAt,
    );
    const reply = await host.handler({
      project: "proj",
      route: "command",
      state: false,
      body: JSON.stringify({
        requestId,
        op: "issue.create",
        input: { title: "Host isolation" },
        context: { actor: { kind: "agent", id: "agent-1" } },
      }),
      db,
      seal,
      auth: {
        kind: "device",
        tokenId: issued.tokenId,
        device: issued.device,
        session: issued.session,
        expiresAt: issued.expiresAt,
      },
      now: issuedAt + 1_000,
      method: "POST",
      search: "",
      presented: issued.token,
    });
    expect(reply.status).toBe(200);
    return issued.id;
  };
  try {
    const tokenA = await createThrough(hostA, dbA, "host-a-create");
    expect(pushesA).toHaveLength(1);
    expect(pushesA[0]?.project).toBe("proj");
    expect(pushesA[0]?.db).toBe(dbA);
    expect(pushesB).toEqual([]);
    await createThrough(hostB, dbB, "host-b-create");
    expect(pushesB).toHaveLength(1);
    expect(pushesB[0]?.db).toBe(dbB);
    expect(pushesA).toHaveLength(1);
    hostA.tokens.revoke(dbA, seal, tokenA, issuedAt + 2_000);
    expect(revokesA).toHaveLength(1);
    expect(revokesA[0]?.db).toBe(dbA);
    expect(revokesB).toEqual([]);
  } finally {
    await hostA.close();
    await hostB.close();
    dbA.close();
    dbB.close();
  }
}, 30_000);

test("closing a v3 host unsubscribes its push and revoke listeners", async () => {
  const issuedAt = Date.now();
  const host = createV3Host();
  const db = makeDatabase();
  const seal = "B".repeat(43);
  const pushes: SyncPush[] = [];
  const revokes: SyncRevoke[] = [];
  host.sync.onPush((push) => pushes.push(push));
  host.sync.onRevoke((revoke) => revokes.push(revoke));
  const issued = await host.tokens.issue(
    db,
    seal,
    { device: "laptop", session: "s1", ttlMs: 3_600_000 },
    issuedAt,
  );
  try {
    await host.close();
    const reply = await host.handler({
      project: "proj",
      route: "command",
      state: false,
      body: JSON.stringify({
        requestId: "after-close-create",
        op: "issue.create",
        input: { title: "After close" },
        context: { actor: { kind: "agent", id: "agent-1" } },
      }),
      db,
      seal,
      auth: {
        kind: "device",
        tokenId: issued.tokenId,
        device: issued.device,
        session: issued.session,
        expiresAt: issued.expiresAt,
      },
      now: issuedAt + 1_000,
      method: "POST",
      search: "",
      presented: issued.token,
    });
    expect(reply.status).toBe(200);
    host.tokens.revoke(db, seal, issued.id, issuedAt + 2_000);
    expect(pushes).toEqual([]);
    expect(revokes).toEqual([]);
  } finally {
    await host.close();
    db.close();
  }
}, 30_000);

test("a failed push parse retains changed keys so a later write pushes the missed issue", () => {
  const db = makeDatabase();
  const state = {
    history: [],
    historyFloor: 1,
  } as unknown as Parameters<typeof recordPush>[0];
  const changed = new Set<string>(["r7"]);
  const root: Record<string, unknown> = {
    incarnation: 7,
    restoreEpoch: "epoch-0",
  };
  const image = {
    changed,
    head: 9,
    root,
  } as unknown as Parameters<typeof recordPush>[1];
  const pushes: SyncPush[] = [];
  const emit = (push: SyncPush): void => {
    pushes.push(push);
  };
  const context = { project: "proj", prefix: "proj", db };
  try {
    recordPush(state, image, 9, context, emit);
    expect([...changed]).toEqual(["r7"]);
    expect(pushes).toEqual([]);
    expect(state.history).toEqual([]);
    root.incarnation = "incarnation-0";
    recordPush(state, image, 9, context, emit);
    expect([...changed]).toEqual([]);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]?.issues).toEqual(["proj-7"]);
    expect(pushes[0]?.db).toBe(db);
    expect(state.history).toHaveLength(1);
  } finally {
    db.close();
  }
}, 30_000);
