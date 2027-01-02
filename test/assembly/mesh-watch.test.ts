import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { generateKeyPairSync, type KeyObject, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readLiveMeshNodeConfig,
  writeMeshNodeConfig,
} from "../../src/assembly/mesh-config.ts";
import { createMeshExchange } from "../../src/assembly/mesh-exchange.ts";
import { listenMesh } from "../../src/assembly/mesh-node.ts";
import {
  createMeshWatcher,
  MESH_CHECK_MS,
  MESH_FULL_READ_MS,
  NODE_FILES,
  type WatchFileInfo,
} from "../../src/assembly/mesh-watch.ts";
import { validateMeshNodeConfig } from "../../src/contract/mesh-config.ts";

setDefaultTimeout(15_000);

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDeviceDir(): string {
  const parent = mkdtempSync(join(tmpdir(), "forge-mesh-watch-"));
  dirs.push(parent);
  return join(parent, "device");
}

const pem = (key: KeyObject) =>
  key.export({ format: "pem", type: "spki" }).toString();

function fakeInfo(overrides: Partial<WatchFileInfo> = {}): WatchFileInfo {
  return {
    dev: 1n,
    ino: 42n,
    mode: 0o100600n,
    uid: 1000n,
    gid: 1000n,
    nlink: 1n,
    size: 128n,
    mtimeNs: 1000n,
    ctimeNs: 1000n,
    birthtimeNs: 1000n,
    isFile: () => true,
    isSymbolicLink: () => false,
    ...overrides,
  } as WatchFileInfo;
}

function makeConfig(
  peers: { nodeId: string; role: "hub" | "worker"; publicKeyPem: string }[],
) {
  return validateMeshNodeConfig({
    v: 1,
    enabled: true,
    role: "hub",
    nodeId: "desk",
    peers,
  });
}

async function connectPeer(
  port: number,
  nodeId: string,
  role: "hub" | "worker",
  peerKey: ReturnType<typeof generateKeyPairSync>,
  hubPublicKey: KeyObject,
  signal: AbortSignal,
) {
  const socket = createConnection(port, "127.0.0.1");
  await once(socket, "connect");
  const channel = await createMeshExchange(socket, signal, 1500);
  await channel.prove(randomBytes(32), signal);
  await channel.authenticate(
    { nodeId, role, privateKey: peerKey.privateKey },
    { role: "hub", publicKey: hubPublicKey },
    signal,
  );
  return { socket, channel };
}

function captureIntervals(ms: number) {
  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  const ticks: (() => void)[] = [];
  const cleared: unknown[] = [];
  let created = 0;
  const handles = new Set<unknown>();
  const setSpy = spyOn(globalThis, "setInterval").mockImplementation(((
    fn: () => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    const handle = realSet(fn, delay === ms ? 60_000 : delay, ...args);
    if (delay === ms) {
      created++;
      ticks.push(fn);
      handles.add(handle);
    }
    return handle;
  }) as typeof setInterval);
  const clearSpy = spyOn(globalThis, "clearInterval").mockImplementation(((
    id: ReturnType<typeof setInterval>,
  ) => {
    if (handles.has(id)) cleared.push(id);
    realClear(id);
  }) as typeof clearInterval);
  return {
    ticks,
    cleared,
    created: () => created,
    restore() {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    },
  };
}

test("trust removed closes the open connection promptly", async () => {
  const dir = tempDeviceDir();
  const desk = generateKeyPairSync("ed25519");
  const laptop = generateKeyPairSync("ed25519");
  const initial = makeConfig([
    { nodeId: "laptop", role: "worker", publicKeyPem: pem(laptop.publicKey) },
  ]);
  writeMeshNodeConfig(dir, initial);
  const control = new AbortController();
  const listener = await listenMesh(
    initial,
    { privateKey: desk.privateKey, handle: (request) => request },
    {
      port: 0,
      root: dir,
      current: () => readLiveMeshNodeConfig(dir),
    },
    control.signal,
  );
  try {
    const { socket } = await connectPeer(
      listener.port,
      "laptop",
      "worker",
      laptop,
      desk.publicKey,
      control.signal,
    );
    const closed = once(socket, "close");
    writeMeshNodeConfig(dir, makeConfig([]));
    await closed;
    expect(socket.destroyed).toBe(true);
  } finally {
    await listener.close();
  }
});

test("replacing settings with equal size and equal mtime still closes the connection", async () => {
  const dir = tempDeviceDir();
  const desk = generateKeyPairSync("ed25519");
  const laptop = generateKeyPairSync("ed25519");
  const initial = makeConfig([
    { nodeId: "laptop", role: "worker", publicKeyPem: pem(laptop.publicKey) },
  ]);
  writeMeshNodeConfig(dir, initial);
  const filePath = join(dir, "mesh-node.json");
  const original = readFileSync(filePath, "utf8");
  const originalStat = statSync(filePath);
  const replacement = original.replace('"laptop"', '"laptoq"');
  expect(replacement).not.toBe(original);
  expect(Buffer.byteLength(replacement)).toBe(Buffer.byteLength(original));
  const control = new AbortController();
  const listener = await listenMesh(
    initial,
    { privateKey: desk.privateKey, handle: (request) => request },
    {
      port: 0,
      root: dir,
      current: () => readLiveMeshNodeConfig(dir),
    },
    control.signal,
  );
  try {
    const { socket } = await connectPeer(
      listener.port,
      "laptop",
      "worker",
      laptop,
      desk.publicKey,
      control.signal,
    );
    const closed = once(socket, "close");
    writeFileSync(filePath, replacement);
    utimesSync(filePath, originalStat.atime, originalStat.mtime);
    await closed;
    expect(socket.destroyed).toBe(true);
  } finally {
    await listener.close();
  }
});

test("an unreadable settings file closes the open connection", async () => {
  const dir = tempDeviceDir();
  const desk = generateKeyPairSync("ed25519");
  const laptop = generateKeyPairSync("ed25519");
  const initial = makeConfig([
    { nodeId: "laptop", role: "worker", publicKeyPem: pem(laptop.publicKey) },
  ]);
  writeMeshNodeConfig(dir, initial);
  const control = new AbortController();
  const listener = await listenMesh(
    initial,
    { privateKey: desk.privateKey, handle: (request) => request },
    {
      port: 0,
      root: dir,
      current: () => readLiveMeshNodeConfig(dir),
    },
    control.signal,
  );
  try {
    const { socket } = await connectPeer(
      listener.port,
      "laptop",
      "worker",
      laptop,
      desk.publicKey,
      control.signal,
    );
    const closed = once(socket, "close");
    writeFileSync(join(dir, "mesh-node.json"), "{not-json");
    await closed;
    expect(socket.destroyed).toBe(true);
  } finally {
    await listener.close();
  }
});

test("ten connections share one check and closing the last one stops the timer", async () => {
  const dir = tempDeviceDir();
  const desk = generateKeyPairSync("ed25519");
  const peerA = generateKeyPairSync("ed25519");
  const peerB = generateKeyPairSync("ed25519");
  const initial = makeConfig([
    { nodeId: "peer-a", role: "worker", publicKeyPem: pem(peerA.publicKey) },
    { nodeId: "peer-b", role: "worker", publicKeyPem: pem(peerB.publicKey) },
  ]);
  writeMeshNodeConfig(dir, initial);
  let reads = 0;
  const control = new AbortController();
  const timers = captureIntervals(MESH_CHECK_MS);
  const listener = await listenMesh(
    initial,
    { privateKey: desk.privateKey, handle: (request) => request },
    {
      port: 0,
      root: dir,
      current: () => {
        reads++;
        return readLiveMeshNodeConfig(dir);
      },
    },
    control.signal,
  );
  const sockets: ReturnType<typeof createConnection>[] = [];
  try {
    for (let i = 0; i < 10; i++) {
      const first = i < 5;
      const connected = await connectPeer(
        listener.port,
        first ? "peer-a" : "peer-b",
        "worker",
        first ? peerA : peerB,
        desk.publicKey,
        control.signal,
      );
      sockets.push(connected.socket);
    }
    expect(timers.created()).toBe(1);
    const afterConnect = reads;
    timers.ticks[0]!();
    expect(reads).toBe(afterConnect + 1);
    timers.ticks[0]!();
    expect(reads).toBe(afterConnect + 1);
    const filePath = join(dir, "mesh-node.json");
    const changed = makeConfig([
      { nodeId: "peer-b", role: "worker", publicKeyPem: pem(peerB.publicKey) },
    ]);
    writeMeshNodeConfig(dir, changed);
    expect(statSync(filePath).isFile()).toBe(true);
    timers.ticks[0]!();
    expect(reads).toBe(afterConnect + 2);
    const closedA = Promise.all(
      sockets.slice(0, 5).map((socket) => once(socket, "close")),
    );
    await closedA;
    expect(timers.cleared.length).toBe(0);
    const closedB = Promise.all(
      sockets.slice(5).map((socket) => once(socket, "close")),
    );
    for (const socket of sockets.slice(5)) socket.destroy();
    await closedB;
    const deadline = Date.now() + 5000;
    while (timers.cleared.length === 0 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(timers.cleared.length).toBe(1);
  } finally {
    for (const socket of sockets) socket.destroy();
    timers.restore();
    await listener.close();
  }
});

test("handle still performs fresh direct reads before and after handling", async () => {
  const dir = tempDeviceDir();
  const desk = generateKeyPairSync("ed25519");
  const laptop = generateKeyPairSync("ed25519");
  const initial = makeConfig([
    { nodeId: "laptop", role: "worker", publicKeyPem: pem(laptop.publicKey) },
  ]);
  writeMeshNodeConfig(dir, initial);
  let reads = 0;
  const control = new AbortController();
  const timers = captureIntervals(MESH_CHECK_MS);
  const listener = await listenMesh(
    initial,
    { privateKey: desk.privateKey, handle: (request) => request },
    {
      port: 0,
      root: dir,
      current: () => {
        reads++;
        return readLiveMeshNodeConfig(dir);
      },
    },
    control.signal,
  );
  try {
    const { socket, channel } = await connectPeer(
      listener.port,
      "laptop",
      "worker",
      laptop,
      desk.publicKey,
      control.signal,
    );
    const before = reads;
    const reply = await channel.exchange(Buffer.from("ping"), control.signal);
    expect(Buffer.from(reply).toString()).toBe("ping");
    expect(reads).toBe(before + 2);
    socket.destroy();
  } finally {
    timers.restore();
    await listener.close();
  }
});

test("unchanged stamp forces a full read after fullReadMs and reacts to errors, deletions, and ino 0", () => {
  const timers = captureIntervals(MESH_CHECK_MS);
  let clock = 0;
  let info: WatchFileInfo | undefined = fakeInfo();
  let statThrows = false;
  let reads = 0;
  let value = "trusted";
  let shouldThrow = false;
  const seen: string[] = [];
  const watcher = createMeshWatcher({
    checkMs: MESH_CHECK_MS,
    fullReadMs: MESH_FULL_READ_MS,
    now: () => clock,
    stat: () => {
      if (statThrows) throw new Error("stat failed");
      return info;
    },
  });
  const read = () => {
    reads++;
    if (shouldThrow) throw new Error("unreadable");
    return value;
  };
  try {
    const stops = Array.from({ length: 10 }, () =>
      watcher.watch("/fake/root", NODE_FILES, read, (result) => {
        seen.push(result.ok ? result.value : "error");
      }),
    );
    expect(timers.created()).toBe(1);
    expect(watcher.activeCount()).toBe(1);
    timers.ticks[0]!();
    expect(reads).toBe(1);
    expect(seen.length).toBe(10);
    seen.length = 0;

    value = "revoked";
    clock = MESH_FULL_READ_MS - 1;
    timers.ticks[0]!();
    expect(reads).toBe(1);

    clock = MESH_FULL_READ_MS;
    timers.ticks[0]!();
    expect(reads).toBe(2);
    expect(seen.every((entry) => entry === "revoked")).toBe(true);
    expect(seen.length).toBe(10);
    seen.length = 0;

    info = undefined;
    clock = MESH_FULL_READ_MS + 1;
    timers.ticks[0]!();
    expect(reads).toBe(3);

    info = fakeInfo({ ino: 0n });
    clock = MESH_FULL_READ_MS + 2;
    timers.ticks[0]!();
    expect(reads).toBe(4);

    statThrows = true;
    clock = MESH_FULL_READ_MS + 3;
    timers.ticks[0]!();
    expect(reads).toBe(5);

    statThrows = false;
    info = fakeInfo();
    shouldThrow = true;
    clock = MESH_FULL_READ_MS + 4;
    timers.ticks[0]!();
    expect(reads).toBe(6);
    expect(seen.slice(-10).every((entry) => entry === "error")).toBe(true);

    shouldThrow = false;
    clock = MESH_FULL_READ_MS + 5;
    timers.ticks[0]!();
    expect(reads).toBe(7);

    clock -= 5000;
    timers.ticks[0]!();
    expect(reads).toBe(8);

    for (const stop of stops.slice(0, 9)) stop();
    expect(timers.cleared.length).toBe(0);
    expect(watcher.activeCount()).toBe(1);
    stops[9]!();
    stops[9]!();
    expect(timers.cleared.length).toBe(1);
    expect(watcher.activeCount()).toBe(0);
  } finally {
    timers.restore();
  }
});
