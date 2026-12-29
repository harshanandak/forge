import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import {
  appendStreams,
  readStreams,
  type StreamItem,
} from "../../cloud/src/stream-store.ts";
import {
  createV3Host,
  recordPush,
  type SyncPush,
  type SyncRevoke,
} from "../../cloud/src/serve-bridge.ts";
import { createWsServerPort } from "../../src/adapters/ws-server/index.ts";
import type {
  WsServerPort,
  WsServerSocket,
} from "../../src/ports/ws-server.ts";
import {
  changedFrames,
  parseSyncFrame,
  SYNC_FRAME_BYTES,
} from "../../src/serve/sync.ts";
import { makeDatabase } from "./support.ts";

const sleep = (ms: number): Promise<void> =>
  new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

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
    expect(parsed.issues.length).toBeLessThanOrEqual(251);
    seen.push(...parsed.issues);
  }
  expect(seen).toEqual(issues);
  expect(changedFrames("e", 0, [])).toHaveLength(1);
}, 30_000);

test("split hello replies tag every batch and only the final batch is last", () => {
  const issues = Array.from({ length: 500 }, (_, i) => String(i));
  const frames = changedFrames("e", 42, issues, true);
  expect(frames.length).toBeGreaterThan(1);
  for (const [index, text] of frames.entries()) {
    const frame = JSON.parse(text) as {
      reply: string;
      issues: string[];
      last?: boolean;
    };
    expect(frame.reply).toBe("hello");
    expect(frame.issues.length).toBeLessThanOrEqual(249);
    if (index === frames.length - 1) expect(frame.last).toBe(true);
    else expect(frame).not.toHaveProperty("last");
  }
}, 30_000);

interface WsContractClient {
  readonly messages: string[];
  send(data: string): void;
  close(): void;
  waitForText(text: string): Promise<void>;
}

interface WsContractTransport {
  connect(
    onSocket: (socket: WsServerSocket) => void,
  ): Promise<WsContractClient>;
  close(): Promise<void>;
}

const withDeadline = async (
  pending: Promise<void>,
  label: string,
): Promise<void> => {
  await Promise.race([
    pending,
    sleep(5_000).then(() => {
      throw new Error(`timed out waiting for ${label}`);
    }),
  ]);
};

async function runWsServerPortContract(
  transport: WsContractTransport,
): Promise<void> {
  const serverMessages: string[] = [];
  let resolvePong: () => void = () => undefined;
  const pongSeen = new Promise<void>((resolvePongSeen) => {
    resolvePong = resolvePongSeen;
  });
  let resolveServerClosed: () => void = () => undefined;
  const serverClosed = new Promise<void>((resolveClosed) => {
    resolveServerClosed = resolveClosed;
  });
  let resolveSecondClosed: () => void = () => undefined;
  const secondClosed = new Promise<void>((resolveClosed) => {
    resolveSecondClosed = resolveClosed;
  });
  try {
    const client = await transport.connect((wsSocket) => {
      wsSocket.onMessage((data) => {
        serverMessages.push(String(data));
        wsSocket.send(`echo:${String(data)}`);
        wsSocket.ping();
      });
      wsSocket.onPong(() => {
        resolvePong();
      });
      wsSocket.onClose(() => {
        resolveServerClosed();
      });
    });
    client.send("hello-contract");
    await client.waitForText("echo:hello-contract");
    expect(serverMessages).toEqual(["hello-contract"]);
    expect(client.messages).toContain("echo:hello-contract");
    await withDeadline(pongSeen, "pong");
    client.close();
    await withDeadline(serverClosed, "server close");
    await transport.connect((wsSocket) => {
      wsSocket.onClose(() => {
        resolveSecondClosed();
      });
    });
  } finally {
    await transport.close();
  }
  await withDeadline(secondClosed, "teardown close notification");
}

function realWsContractTransport(): WsContractTransport {
  const port = createWsServerPort({ maxPayload: 64 * 1024 });
  const server = createServer();
  let onSocketHandler: ((socket: WsServerSocket) => void) | undefined;
  server.on("upgrade", (request, socket, head) => {
    let socketCalled = false;
    port.handleUpgrade({ request, socket, head }, (wsSocket) => {
      socketCalled = true;
      onSocketHandler?.(wsSocket);
    });
    expect(socketCalled).toBeTrue();
  });
  let listenPromise: Promise<void> | undefined;
  return {
    async connect(onSocket) {
      onSocketHandler = onSocket;
      listenPromise ??= new Promise<void>((resolveListen) => {
        server.listen(0, "127.0.0.1", () => resolveListen());
      });
      await listenPromise;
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
      const socket = new Ctor(`ws://127.0.0.1:${address.port}/anything`, {
        headers: { authorization: "Bearer probe" },
      });
      const messages: string[] = [];
      const waiters: {
        text: string;
        resolveWait: () => void;
      }[] = [];
      let resolveOpened: () => void = () => undefined;
      const opened = new Promise<void>((resolveOpen) => {
        resolveOpened = resolveOpen;
      });
      socket.addEventListener("open", () => resolveOpened());
      socket.addEventListener("message", (event) => {
        const text = String(event.data);
        messages.push(text);
        for (let index = waiters.length - 1; index >= 0; index -= 1) {
          if (waiters[index]!.text === text) {
            waiters[index]!.resolveWait();
            waiters.splice(index, 1);
          }
        }
      });
      socket.addEventListener("error", () => undefined);
      await withDeadline(opened, "open");
      return {
        messages,
        send(data) {
          socket.send(data);
        },
        close() {
          try {
            socket.close();
          } catch {
            return;
          }
        },
        async waitForText(text) {
          if (messages.includes(text)) return;
          await withDeadline(
            new Promise<void>((resolveWait) => {
              waiters.push({ text, resolveWait });
            }),
            text,
          );
        },
      };
    },
    async close() {
      await port.close();
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
    },
  };
}

function fakeWsContractTransport(): WsContractTransport {
  let client:
    | {
        messages: string[];
        deliver(data: string): void;
      }
    | undefined;
  let serverSocket:
    | {
        emitMessage(data: string): void;
        emitPong(): void;
        emitClose(code: number): void;
      }
    | undefined;
  const port: WsServerPort = {
    handleUpgrade(_upgrade, onSocket) {
      const messages: string[] = [];
      let messageListener:
        ((data: unknown, isBinary: boolean) => void) | undefined;
      let pongListener: (() => void) | undefined;
      let closeListener: ((code: number, reason: string) => void) | undefined;
      client = {
        messages,
        deliver(data) {
          messages.push(data);
        },
      };
      serverSocket = {
        emitMessage(data) {
          messageListener?.(data, false);
        },
        emitPong() {
          pongListener?.();
        },
        emitClose(code) {
          closeListener?.(code, "");
        },
      };
      onSocket({
        readyState: 1,
        send: (data) => {
          client?.deliver(String(data));
        },
        close: (code, reason) => {
          closeListener?.(code ?? 1000, reason ?? "");
        },
        terminate: () => {
          closeListener?.(1006, "");
        },
        ping: () => {
          serverSocket?.emitPong();
        },
        onMessage: (listener) => {
          messageListener = listener;
        },
        onPong: (listener) => {
          pongListener = listener;
        },
        onClose: (listener) => {
          closeListener = listener;
        },
        onError: () => undefined,
      });
    },
    close: () => {
      serverSocket?.emitClose(1006);
      return Promise.resolve();
    },
  };
  return {
    connect(onSocket) {
      let socketCalled = false;
      port.handleUpgrade(
        { request: undefined, socket: undefined, head: undefined },
        (socket) => {
          socketCalled = true;
          onSocket(socket);
        },
      );
      expect(socketCalled).toBeTrue();
      const peer = client;
      const peerSocket = serverSocket;
      if (peer === undefined || peerSocket === undefined)
        return Promise.reject(
          new Error("fake ws transport did not create a socket pair"),
        );
      let closed = false;
      return Promise.resolve({
        messages: peer.messages,
        send(data: string) {
          peerSocket.emitMessage(data);
        },
        close() {
          if (closed) return;
          closed = true;
          peerSocket.emitClose(1000);
        },
        waitForText(text: string) {
          return peer.messages.includes(text)
            ? Promise.resolve()
            : Promise.reject(new Error(`fake client never received ${text}`));
        },
      });
    },
    close: async () => {
      await port.close();
    },
  };
}

test("the ws server adapter upgrades, echoes messages, pings and closes through the port", async () => {
  await runWsServerPortContract(realWsContractTransport());
}, 30_000);

test("an in-memory fake ws server port passes the same port contract", async () => {
  await runWsServerPortContract(fakeWsContractTransport());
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
  db.exec(
    "CREATE TABLE IF NOT EXISTS forge_serve_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  );
  const state = {
    history: [],
    historyFloor: 1,
    db,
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

test("catch-up invalidates retained history when a separate handle committed externally", async () => {
  const dir = mkdtempSync(join(tmpdir(), "forge-sync-external-"));
  const path = join(dir, "proj.sqlite");
  const seal = "C".repeat(43);
  const warm = createV3Host();
  const external = createV3Host();
  const warmDb = makeDatabase(path);
  const externalDb = makeDatabase(path);
  const issuedAt = Date.now();
  const createThrough = async (
    host: ReturnType<typeof createV3Host>,
    db: ReturnType<typeof makeDatabase>,
    requestId: string,
    title: string,
  ): Promise<void> => {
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
        input: { title },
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
  };
  try {
    await createThrough(warm, warmDb, "warm-first", "Warm first");
    const baseline = warm.sync.info(warmDb, seal);
    expect(baseline).toBeDefined();
    const epoch = baseline?.epoch ?? "";
    const head = baseline?.head ?? 0;
    await createThrough(external, externalDb, "external-second", "External");
    const afterExternal = warm.sync.catchUp(warmDb, seal, "proj", {
      epoch,
      head,
    });
    expect(afterExternal.kind).toBe("changed");
    if (afterExternal.kind === "changed") {
      expect(afterExternal.head).toBeGreaterThan(head);
      expect(afterExternal.issues).toContain("proj-2");
    }
    await createThrough(warm, warmDb, "warm-third", "Warm third");
    const afterWarm = warm.sync.catchUp(warmDb, seal, "proj", { epoch, head });
    expect(afterWarm.kind).toBe("changed");
    if (afterWarm.kind === "changed") {
      expect(afterWarm.issues).toContain("proj-2");
      expect(afterWarm.issues).toContain("proj-3");
    }
  } finally {
    await warm.close();
    await external.close();
    warmDb.close();
    externalDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("rotating the sync epoch separates a restored timeline and persists across hosts", async () => {
  const host = createV3Host();
  const db = makeDatabase();
  const seal = "D".repeat(43);
  try {
    await host.tokens.issue(
      db,
      seal,
      { device: "laptop", session: "s1", ttlMs: 60_000 },
      1_000,
    );
    const before = host.sync.info(db, seal);
    expect(before).toBeDefined();
    const originalEpoch = before?.epoch ?? "";
    const head = before?.head ?? 0;
    host.sync.rotateEpoch(db);
    const afterRotate = host.sync.info(db, seal);
    expect(afterRotate?.head).toBe(head);
    expect(afterRotate?.epoch).not.toBe(originalEpoch);
    expect(afterRotate?.epoch).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(
      host.sync.catchUp(db, seal, "proj", { epoch: originalEpoch, head }),
    ).toEqual({ kind: "restored" });
    const rotatedEpoch = afterRotate?.epoch ?? "";
    expect(
      host.sync.catchUp(db, seal, "proj", { epoch: rotatedEpoch, head }),
    ).toEqual({ kind: "current", epoch: rotatedEpoch, head });
    const restarted = createV3Host();
    try {
      expect(restarted.sync.info(db, seal)?.epoch).toBe(afterRotate?.epoch);
    } finally {
      await restarted.close();
    }
    host.sync.rotateEpoch(db);
    expect(host.sync.info(db, seal)?.epoch).not.toBe(afterRotate?.epoch);
  } finally {
    await host.close();
    db.close();
  }
}, 30_000);

test("changed frames refuse an oversize singleton issue and an oversize envelope", () => {
  expect(() => changedFrames("e", 1, ["x".repeat(4_096)])).toThrow();
  expect(() => changedFrames("e".repeat(4_096), 1, ["proj-1"])).toThrow();
  expect(() => changedFrames("e".repeat(4_096), 1, [])).toThrow();
  expect(changedFrames("e", 1, ["proj-1"])).toHaveLength(1);
}, 30_000);

test("a malformed sync epoch salt is never reported as the original epoch", async () => {
  const host = createV3Host();
  const db = makeDatabase();
  const seal = "E".repeat(43);
  try {
    await host.tokens.issue(
      db,
      seal,
      { device: "laptop", session: "s1", ttlMs: 60_000 },
      1_000,
    );
    host.sync.rotateEpoch(db);
    const rotated = host.sync.info(db, seal);
    expect(rotated).toBeDefined();
    db.run("UPDATE forge_serve_kv SET value='42' WHERE key='sync_epoch_salt'");
    expect(host.sync.info(db, seal)).toBeUndefined();
    expect(
      host.sync.catchUp(db, seal, "proj", {
        epoch: rotated?.epoch ?? "",
        head: rotated?.head ?? 0,
      }),
    ).toEqual({ kind: "restored" });
  } finally {
    await host.close();
    db.close();
  }
}, 30_000);

const streamEntry = (
  device: string,
  sequence: number,
  body: string,
): StreamItem => ({
  scope: "user",
  block: "io.example/test",
  name: "events",
  device,
  sequence,
  author: "owner",
  body,
  kind: "log",
});

test("restoring a home rotates the stream epoch and forces a full reread", async () => {
  for (const withV3Root of [true, false]) {
    const dir = mkdtempSync(join(tmpdir(), "forge-stream-restore-"));
    const livePath = join(dir, "live.sqlite");
    const backupPath = join(dir, "backup.sqlite");
    const restoredPath = join(dir, "restored.sqlite");
    const host = createV3Host();
    const seal = "F".repeat(43);
    const live = makeDatabase(livePath);
    try {
      if (withV3Root)
        await host.tokens.issue(
          live,
          seal,
          { device: "laptop", session: "s1", ttlMs: 60_000 },
          1_000,
        );
      const syncBefore = withV3Root ? host.sync.info(live, seal) : undefined;
      const first = streamEntry("a", 1, '"first"');
      const second = streamEntry("a", 2, '"second"');
      const afterBackup = streamEntry("b", 1, '"after-backup"');
      const afterRestore = streamEntry("c", 1, '"after-restore"');
      appendStreams(live, { FORGE_HOME_STREAMS: "1" }, [first, second]);
      const streamEpochBefore = String(
        live.get("SELECT epoch FROM stream_home")?.epoch,
      );
      live.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      copyFileSync(livePath, backupPath);
      appendStreams(live, { FORGE_HOME_STREAMS: "1" }, [afterBackup]);
      const caughtUp = readStreams(live);
      expect(caughtUp.restart).toBe(false);
      if (caughtUp.restart) throw new Error("Unexpected restart");
      const cursor = caughtUp.next;
      expect(cursor.txSeq).toBe(3);

      copyFileSync(backupPath, restoredPath);
      const restored = makeDatabase(restoredPath);
      try {
        host.sync.rotateEpoch(restored);
        const streamEpochAfter = String(
          restored.get("SELECT epoch FROM stream_home")?.epoch,
        );
        expect(streamEpochAfter).not.toBe(streamEpochBefore);
        if (withV3Root) {
          expect(host.sync.info(restored, seal)?.epoch).not.toBe(
            syncBefore?.epoch,
          );
        } else {
          expect(
            restored.all(
              "SELECT name FROM sqlite_schema WHERE name='forge_serve_kv'",
            ),
          ).toEqual([]);
        }
        appendStreams(restored, { FORGE_HOME_STREAMS: "1" }, [afterRestore]);
        expect(readStreams(restored, cursor)).toEqual({
          restart: true,
          tombstoneWatermarkSeq: 0,
        });
        const reread = readStreams(restored);
        expect(reread.restart).toBe(false);
        if (reread.restart) throw new Error("Unexpected restart");
        expect(reread.changes.map((c) => c.txSeq)).toEqual([1, 2, 3]);
        expect(reread.changes.map((c) => c.item)).toEqual([
          first,
          second,
          afterRestore,
        ]);
        expect(reread.more).toBe(false);
      } finally {
        restored.close();
      }
    } finally {
      live.close();
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
}, 30_000);

test("restoring a home without stream tables creates none", async () => {
  for (const withV3Root of [true, false]) {
    const host = createV3Host();
    const db = makeDatabase();
    const seal = "G".repeat(43);
    try {
      if (withV3Root)
        await host.tokens.issue(
          db,
          seal,
          { device: "laptop", session: "s1", ttlMs: 60_000 },
          1_000,
        );
      host.sync.rotateEpoch(db);
      expect(
        db.all(
          "SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'stream_%'",
        ),
      ).toEqual([]);
      if (!withV3Root)
        expect(db.all("SELECT name FROM sqlite_schema")).toEqual([]);
    } finally {
      await host.close();
      db.close();
    }
  }
}, 30_000);

test("rotateEpoch rolls back the stream epoch if updating the sync salt fails", async () => {
  const host = createV3Host();
  const db = makeDatabase();
  const seal = "H".repeat(43);
  try {
    await host.tokens.issue(
      db,
      seal,
      { device: "laptop", session: "s1", ttlMs: 60_000 },
      1_000,
    );
    appendStreams(db, { FORGE_HOME_STREAMS: "1" }, [
      streamEntry("a", 1, '"one"'),
    ]);
    const before = String(db.get("SELECT epoch FROM stream_home")?.epoch);
    const failing = {
      ...db,
      run(
        sql: string,
        params?: readonly import("../../src/ports/store.ts").SqlValue[],
      ) {
        if (sql.includes("forge_serve_kv"))
          throw new Error("salt write failed");
        return db.run(sql, params);
      },
    };
    expect(() => host.sync.rotateEpoch(failing)).toThrow("salt write failed");
    expect(String(db.get("SELECT epoch FROM stream_home")?.epoch)).toBe(before);
  } finally {
    await host.close();
    db.close();
  }
}, 30_000);

test("direct token revoke records the released lease in pushes and catch-up history", async () => {
  const host = createV3Host();
  const db = makeDatabase();
  const seal = "F".repeat(43);
  const issuedAt = Date.now();
  const pushes: SyncPush[] = [];
  host.sync.onPush((push) => {
    pushes.push(push);
  });
  const call = async (
    token: Awaited<ReturnType<typeof host.tokens.issue>>,
    body: Record<string, unknown>,
    requestId: string,
  ): Promise<string> =>
    (
      await host.handler({
        project: "proj",
        route: "command",
        state: false,
        body: JSON.stringify({
          requestId,
          ...body,
        }),
        db,
        seal,
        auth: {
          kind: "device",
          tokenId: token.tokenId,
          device: token.device,
          session: token.session,
          expiresAt: token.expiresAt,
        },
        now: issuedAt + 1_000,
        method: "POST",
        search: "",
        presented: token.token,
      })
    ).status === 200
      ? ""
      : "failed";
  try {
    const keeper = await host.tokens.issue(
      db,
      seal,
      { device: "laptop", session: "s1", ttlMs: 3_600_000 },
      issuedAt,
    );
    const releaser = await host.tokens.issue(
      db,
      seal,
      { device: "phone", session: "sp1", ttlMs: 3_600_000 },
      issuedAt,
    );
    expect(
      await call(
        keeper,
        {
          op: "issue.create",
          input: { title: "Revoke push" },
          context: { actor: { kind: "agent", id: "agent-1" } },
        },
        "revoke-push-create",
      ),
    ).toBe("");
    const baseline = host.sync.info(db, seal);
    expect(baseline).toBeDefined();
    expect(
      await call(
        releaser,
        {
          op: "issue.claim",
          input: { id: "proj-1", ttlSeconds: 600 },
          context: {
            actor: { kind: "agent", id: "agent-1" },
            session: { id: "sp1", device: "phone" },
          },
        },
        "revoke-push-claim",
      ),
    ).toBe("");
    const beforeRevoke = host.sync.info(db, seal);
    pushes.length = 0;
    host.tokens.revoke(db, seal, releaser.id, issuedAt + 2_000);
    expect(pushes.some((push) => push.issues.includes("proj-1"))).toBeTrue();
    const caught = host.sync.catchUp(db, seal, "proj", {
      epoch: beforeRevoke?.epoch ?? "",
      head: beforeRevoke?.head ?? 0,
    });
    expect(caught.kind).toBe("changed");
    if (caught.kind === "changed") expect(caught.issues).toContain("proj-1");
    expect(baseline?.head).toBeLessThan(beforeRevoke?.head ?? 0);
  } finally {
    await host.close();
    db.close();
  }
}, 30_000);

test("checkpointing an external commit invalidates retained catch-up history", async () => {
  const dir = mkdtempSync(join(tmpdir(), "forge-sync-checkpoint-"));
  const path = join(dir, "proj.sqlite");
  const seal = "G".repeat(43);
  const warm = createV3Host();
  const external = createV3Host();
  const warmDb = makeDatabase(path);
  const externalDb = makeDatabase(path);
  const issuedAt = Date.now();
  const createThrough = async (
    host: ReturnType<typeof createV3Host>,
    db: ReturnType<typeof makeDatabase>,
    requestId: string,
    title: string,
  ): Promise<void> => {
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
        input: { title },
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
  };
  try {
    await createThrough(warm, warmDb, "checkpoint-first", "Warm first");
    const baseline = warm.sync.info(warmDb, seal);
    expect(baseline).toBeDefined();
    const epoch = baseline?.epoch ?? "";
    const head = baseline?.head ?? 0;
    await createThrough(external, externalDb, "checkpoint-second", "External");
    await warm.checkpoint(warmDb, seal);
    const caught = warm.sync.catchUp(warmDb, seal, "proj", { epoch, head });
    expect(caught.kind).toBe("changed");
    if (caught.kind === "changed") {
      expect(caught.head).toBeGreaterThan(head);
      expect(caught.issues).toContain("proj-2");
    }
  } finally {
    await warm.close();
    await external.close();
    warmDb.close();
    externalDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
