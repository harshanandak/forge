import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { createHash, createPublicKey, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import timers from "node:timers/promises";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";
import { TLSSocket } from "node:tls";
import * as meshConfig from "../../src/assembly/mesh-config.ts";
import {
  readMeshNodeConfig,
  writeMeshNodeConfig,
} from "../../src/assembly/mesh-config.ts";
import { checkedLimits, openLink } from "../../src/assembly/mesh-exchange.ts";
import { session } from "../../src/assembly/mesh-session.ts";
import { join, openInvite } from "../../src/assembly/mesh-join.ts";
import type { JoinPeer } from "../../src/assembly/mesh-join-codec.ts";
import {
  describePeer,
  pair,
  trustedPeer,
} from "../../src/assembly/mesh-pair.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";

setDefaultTimeout(20000);

const host = "127.0.0.1";
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function deviceRoot() {
  const dir = mkdtempSync(pathJoin(tmpdir(), "forge-pair-fix-"));
  dirs.push(dir);
  return pathJoin(dir, "device");
}

function makeDevice(nodeId: string, role: JoinPeer["role"] = "worker") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    own: {
      nodeId,
      role,
      publicKeyPem: publicKey
        .export({ format: "pem", type: "spki" })
        .toString()
        .trim(),
    },
    identity: { role, privateKey },
  };
}

function sha256(pem: string) {
  return createHash("sha256")
    .update(createPublicKey(pem).export({ format: "der", type: "spki" }))
    .digest("hex");
}

async function runPair(
  root: string,
  inviting: boolean,
  port: number | undefined,
  signal: AbortSignal,
  onPrompt: (text: string, type: (text: string) => void) => void,
) {
  const stdinDesc = Object.getOwnPropertyDescriptor(process, "stdin");
  const fakeStdin = Object.assign(new PassThrough(), {
    setRawMode: () => fakeStdin,
    isRaw: false,
  });
  const stderr = process.stderr;
  const origWrite = stderr.write.bind(stderr);
  let captured = "";
  const type = (text: string) => {
    fakeStdin.write(Buffer.from(text));
  };
  Object.defineProperty(process, "stdin", {
    value: fakeStdin,
    configurable: true,
    writable: true,
  });
  stderr.write = (chunk: string | Uint8Array) => {
    captured += Buffer.isBuffer(chunk)
      ? chunk.toString()
      : typeof chunk === "string"
        ? chunk
        : Buffer.from(chunk).toString();
    onPrompt(captured, type);
    return true;
  };
  try {
    return await pair(root, inviting, port, signal);
  } finally {
    stderr.write = origWrite;
    fakeStdin.destroy();
    if (stdinDesc) Object.defineProperty(process, "stdin", stdinDesc);
  }
}

const runInviter = (
  root: string,
  signal: AbortSignal,
  onPrompt: (text: string, type: (text: string) => void) => void,
) => runPair(root, true, undefined, signal, onPrompt);

function setupInviter(root: string, peers: JoinPeer[], files = false) {
  writeMeshNodeConfig(root, {
    v: 1,
    enabled: false,
    role: "hub",
    nodeId: "device-a",
    ...(files ? { files: true } : {}),
    peers,
  });
}

async function dialJoiner(
  line: string,
  joiner: ReturnType<typeof makeDevice> & { own: JoinPeer },
  signal: AbortSignal,
  onCode?: (code: string) => void,
) {
  const cancelJoin = new AbortController();
  const combined = AbortSignal.any([signal, cancelJoin.signal]);
  let connects = 0;
  let refusedSent = false;
  const origWrite = Reflect.get(TLSSocket.prototype, "write");
  Reflect.set(
    TLSSocket.prototype,
    "write",
    function (this: TLSSocket, ...args: unknown[]) {
      const chunk = args[0];
      if (
        Buffer.isBuffer(chunk) &&
        chunk.subarray(4).toString().includes('"status":"refused"')
      )
        refusedSent = true;
      return Reflect.apply(origWrite, this, args) as boolean;
    },
  );
  const result = join({
    ...joiner,
    line,
    clock: Date.now,
    signal: combined,
    lookup: () => undefined,
    async connect(_hosts, port, cancel) {
      connects++;
      if (connects > 1) {
        cancelJoin.abort();
        throw new Error("unexpected-retry");
      }
      const socket = connect({ host, port, signal: cancel });
      await once(socket, "connect", { signal: cancel });
      return socket;
    },
    showCode(code) {
      onCode?.(code);
    },
  });
  try {
    return { ok: true as const, value: await result, connects, refusedSent };
  } catch (error) {
    return {
      ok: false as const,
      message: error instanceof Error ? error.message : String(error),
      connects,
      refusedSent,
    };
  } finally {
    Reflect.set(TLSSocket.prototype, "write", origWrite);
  }
}

function makeLineWaiter() {
  const line = Promise.withResolvers<string>();
  const prompt = Promise.withResolvers<string>();
  const onPrompt = (text: string) => {
    const found = /forge-join\/2\.[\w-]+/.exec(text);
    if (found) line.resolve(found[0]);
    if (text.includes("Type the code shown on that device:"))
      prompt.resolve(text);
  };
  return { line: line.promise, prompt: prompt.promise, onPrompt };
}

test("inviter refuses trusted hub claiming worker before asking and saves nothing", async () => {
  const root = deviceRoot();
  const joiner = makeDevice("device-b", "worker");
  const savedPeer: JoinPeer = {
    ...joiner.own,
    role: "hub",
    lan: { host, port: 4321 },
  };
  setupInviter(root, [savedPeer], true);
  const stop = new AbortController();
  const waiter = makeLineWaiter();
  let prompted = false;
  let sendCode!: (code: string) => void;
  const inviter = runInviter(root, stop.signal, (text, type) => {
    sendCode = type;
    if (text.includes("Type the code shown on that device:")) prompted = true;
    waiter.onPrompt(text);
  });
  const line = await waiter.line;
  const joining = dialJoiner(
    line,
    { ...joiner, own: { ...joiner.own, lan: { host, port: 5432 } } },
    stop.signal,
    (code) => {
      void waiter.prompt.then(() => sendCode(code + "\r"));
    },
  );
  const [inviterErr, joined] = await Promise.all([
    inviter.catch((error: unknown) => error),
    joining,
  ]);
  expect(prompted).toBe(false);
  expect(inviterErr).toBeInstanceOf(ForgeFailure);
  expect((inviterErr as ForgeFailure).error.code).toBe("INPUT_CONFLICT");
  expect((inviterErr as ForgeFailure).error.message).toBe(
    "device-b is already saved as hub, not worker. Run forge mesh untrust device-b, then pair again.",
  );
  expect(joined).toEqual({
    ok: false,
    message: "invalid",
    connects: 1,
    refusedSent: true,
  });
  expect(readMeshNodeConfig(root).peers).toEqual([savedPeer]);
});

test("joiner refuses trusted hub claiming worker before showing code and saves nothing", async () => {
  const root = deviceRoot();
  const inviter = makeDevice("device-a", "worker");
  const savedPeer: JoinPeer = {
    ...inviter.own,
    role: "hub",
    lan: { host, port: 4321 },
  };
  writeMeshNodeConfig(root, {
    v: 1,
    enabled: false,
    role: "worker",
    nodeId: "device-b",
    files: true,
    peers: [savedPeer],
  });
  const stop = new AbortController();
  const server = createServer();
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const live = openInvite({
    own: { ...inviter.own, lan: { host, port } },
    identity: inviter.identity,
    addresses: [host],
    port,
    acceptedRole: "worker",
    clock: Date.now,
    lookup: () => undefined,
    signal: stop.signal,
  });
  server.on("connection", (socket) => void live.answer(socket));
  let sent = false;
  let showedCode = false;
  try {
    const err = await runPair(root, false, port, stop.signal, (text, type) => {
      if (
        !showedCode &&
        text.includes("Type this code on the inviting device:")
      ) {
        showedCode = true;
        stop.abort();
      }
      if (!sent && text.includes("Paste the invite line:")) {
        sent = true;
        queueMicrotask(() => type(live.line + "\r"));
      }
    }).catch((error: unknown) => error);
    expect(showedCode).toBe(false);
    expect(err).toBeInstanceOf(ForgeFailure);
    expect((err as ForgeFailure).error.code).toBe("INPUT_CONFLICT");
    expect((err as ForgeFailure).error.message).toBe(
      "device-a is already saved as hub, not worker. Run forge mesh untrust device-a, then pair again.",
    );
    expect(readMeshNodeConfig(root).peers).toEqual([savedPeer]);
  } finally {
    live.close();
    stop.abort();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("equal-role repair is shown, signed and saved with updated port", async () => {
  const root = deviceRoot();
  const joiner = makeDevice("device-b", "worker");
  const savedPeer: JoinPeer = {
    ...joiner.own,
    role: "worker",
    lan: { host, port: 4321 },
  };
  setupInviter(root, [savedPeer]);
  const stop = new AbortController();
  const waiter = makeLineWaiter();
  let sendCode!: (code: string) => void;
  const inviter = runInviter(root, stop.signal, (text, type) => {
    sendCode = type;
    waiter.onPrompt(text);
  });
  const line = await waiter.line;
  const joining = dialJoiner(
    line,
    { ...joiner, own: { ...joiner.own, lan: { host, port: 5432 } } },
    stop.signal,
    (code) => {
      void waiter.prompt.then(() => sendCode(code + "\r"));
    },
  );
  const [joined] = await Promise.all([joining, inviter]);
  const prompt = await waiter.prompt;
  expect(prompt).toContain(
    `device-b (worker) requests access. SHA-256 ${sha256(joiner.own.publicKeyPem)}`,
  );
  expect(joined.ok).toBe(true);
  if (joined.ok) expect(joined.value.grant.role).toBe("worker");
  const cfg = readMeshNodeConfig(root);
  expect(cfg.peers).toEqual([{ ...savedPeer, lan: { host, port: 5432 } }]);
});

for (const change of ["remove", "role", "key", "add"] as const) {
  test(`refuses and saves nothing when trust changes before code: ${change}`, async () => {
    const root = deviceRoot();
    const joiner = makeDevice("device-b", "worker");
    const other = makeDevice("device-b", "worker");
    const initial: JoinPeer[] =
      change === "add"
        ? []
        : [
            {
              ...joiner.own,
              role: "worker",
              lan: { host, port: 4321 },
            },
          ];
    setupInviter(root, initial);
    const stop = new AbortController();
    const waiter = makeLineWaiter();
    let sendCode!: (code: string) => void;
    const inviter = runInviter(root, stop.signal, (text, type) => {
      sendCode = type;
      waiter.onPrompt(text);
    });
    const line = await waiter.line;
    const updated: JoinPeer[] =
      change === "remove"
        ? []
        : change === "role"
          ? [{ ...joiner.own, role: "hub", lan: { host, port: 4321 } }]
          : change === "key"
            ? [{ ...other.own, role: "worker", lan: { host, port: 4321 } }]
            : [{ ...joiner.own, role: "worker", lan: { host, port: 4321 } }];
    const joining = dialJoiner(
      line,
      { ...joiner, own: { ...joiner.own, lan: { host, port: 5432 } } },
      stop.signal,
      (code) => {
        void waiter.prompt.then(() => {
          const cfg = readMeshNodeConfig(root);
          writeMeshNodeConfig(root, { ...cfg, peers: updated });
          sendCode(code + "\r");
        });
      },
    );
    const [inviterErr, joined] = await Promise.all([
      inviter.catch((error: unknown) => error),
      joining,
    ]);
    const prompt = await waiter.prompt;
    expect(prompt).toContain("device-b (worker)");
    expect(inviterErr).toBeInstanceOf(ForgeFailure);
    expect((inviterErr as ForgeFailure).error.code).toBe("INPUT_CONFLICT");
    expect((inviterErr as ForgeFailure).error.message).toContain(
      change === "role"
        ? "device-b is already saved as hub, not worker"
        : change === "key"
          ? "already in use"
          : "Trust changed during pairing.",
    );
    expect(joined).toEqual({
      ok: false,
      message: "invalid",
      connects: 1,
      refusedSent: true,
    });
    expect(readMeshNodeConfig(root).peers).toEqual(updated);
  });
}

test("lookup failure at claim sends refusal before ending with clear error", async () => {
  const root = deviceRoot();
  const joiner = makeDevice("device-b", "worker");
  setupInviter(root, [], true);
  const stop = new AbortController();
  const waiter = makeLineWaiter();
  const inviter = runInviter(root, stop.signal, waiter.onPrompt);
  const line = await waiter.line;
  const joining = dialJoiner(
    line,
    { ...joiner, own: { ...joiner.own, lan: { host, port: 5432 } } },
    stop.signal,
  );
  const [inviterErr, joined] = await Promise.all([
    inviter.catch((error: unknown) => error),
    joining,
  ]);
  expect(inviterErr).toBeInstanceOf(ForgeFailure);
  expect((inviterErr as ForgeFailure).error.code).toBe("INPUT_CONFLICT");
  expect((inviterErr as ForgeFailure).error.message).toContain("sharing");
  expect(joined).toEqual({
    ok: false,
    message: "invalid",
    connects: 1,
    refusedSent: true,
  });
  expect(readMeshNodeConfig(root).peers).toEqual([]);
});

test("damaged settings after code is shown sends refusal before ending", async () => {
  const root = deviceRoot();
  const joiner = makeDevice("device-b", "worker");
  setupInviter(root, []);
  const stop = new AbortController();
  const waiter = makeLineWaiter();
  let sendCode!: (code: string) => void;
  const inviter = runInviter(root, stop.signal, (text, type) => {
    sendCode = type;
    waiter.onPrompt(text);
  });
  const line = await waiter.line;
  const joining = dialJoiner(
    line,
    { ...joiner, own: { ...joiner.own, lan: { host, port: 5432 } } },
    stop.signal,
    (code) => {
      void waiter.prompt.then(() => {
        writeFileSync(pathJoin(root, "mesh-node.json"), "{broken");
        sendCode(code + "\r");
      });
    },
  );
  const [inviterErr, joined] = await Promise.all([
    inviter.catch((error: unknown) => error),
    joining,
  ]);
  expect(inviterErr).toBeInstanceOf(ForgeFailure);
  expect((inviterErr as ForgeFailure).error.code).toBe("INPUT_INVALID");
  expect(joined).toEqual({
    ok: false,
    message: "invalid",
    connects: 1,
    refusedSent: true,
  });
});

test("peer omitting optional lan field is refused before done", async () => {
  const root = deviceRoot();
  const joiner = makeDevice("device-b", "worker");
  setupInviter(root, []);
  const stop = new AbortController();
  const waiter = makeLineWaiter();
  let prompted = false;
  let sendCode!: (code: string) => void;
  const inviter = runInviter(root, stop.signal, (text, type) => {
    sendCode = type;
    if (text.includes("Type the code shown on that device:")) prompted = true;
    waiter.onPrompt(text);
  });
  const line = await waiter.line;
  const joining = dialJoiner(line, joiner, stop.signal, (code) => {
    void waiter.prompt.then(() => sendCode(code + "\r"));
  });
  const [inviterErr, joined] = await Promise.all([
    inviter.catch((error: unknown) => error),
    joining,
  ]);
  expect(prompted).toBe(false);
  expect(inviterErr).toBeInstanceOf(ForgeFailure);
  expect((inviterErr as ForgeFailure).error.code).toBe("INPUT_INVALID");
  expect((inviterErr as ForgeFailure).error.message).toContain("LAN port");
  expect(joined).toEqual({
    ok: false,
    message: "invalid",
    connects: 1,
    refusedSent: true,
  });
  expect(readMeshNodeConfig(root).peers).toEqual([]);
});

test("stopping the inviting side ends the joining side in under 2 seconds with nothing saved", async () => {
  const inviterRoot = deviceRoot();
  const joinerRoot = deviceRoot();
  const inviterDev = makeDevice("device-a", "hub");
  setupInviter(inviterRoot, []);
  const server = createServer();
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const stopInviter = new AbortController();
  const live = openInvite({
    own: { ...inviterDev.own, lan: { host, port } },
    identity: inviterDev.identity,
    addresses: [host],
    port,
    acceptedRole: "worker",
    clock: Date.now,
    lookup: () => undefined,
    signal: stopInviter.signal,
  });
  server.on("connection", (socket) => void live.answer(socket));
  const stopJoiner = AbortSignal.timeout(3000);
  let sentLine = false;
  let stoppedAt = 0;
  let showedCode = false;
  try {
    const joinerErr = await runPair(
      joinerRoot,
      false,
      port,
      stopJoiner,
      (text, type) => {
        if (!sentLine && text.includes("Paste the invite line:")) {
          sentLine = true;
          queueMicrotask(() => type(live.line + "\r"));
        }
        if (
          !showedCode &&
          text.includes("Type this code on the inviting device:")
        ) {
          showedCode = true;
          stoppedAt = performance.now();
          stopInviter.abort();
        }
      },
    ).catch((error: unknown) => error);
    const elapsed = performance.now() - stoppedAt;
    expect(showedCode).toBe(true);
    expect(joinerErr).toBeInstanceOf(ForgeFailure);
    expect(stopJoiner.aborted).toBe(false);
    expect(elapsed).toBeLessThan(2000);
    await expect(live.result).rejects.toThrow("invalid");
    expect(readMeshNodeConfig(inviterRoot).peers).toEqual([]);
    expect(readMeshNodeConfig(joinerRoot).peers).toEqual([]);
  } finally {
    live.close();
    stopInviter.abort();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function fakeSetTimeout(advance: (ms: number) => void) {
  return spyOn(timers, "setTimeout").mockImplementation(
    (ms = 0, value, options) => {
      advance(ms);
      return timers.setImmediate(value, options);
    },
  );
}

test("inviting device that is gone ends the joining side after about 10 s", async () => {
  const inviter = makeDevice("device-a", "hub");
  const joiner = makeDevice("device-b", "worker");
  const server = createServer();
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  let now = 0;
  const clock = () => now;
  const live = openInvite({
    own: { ...inviter.own, lan: { host, port } },
    identity: inviter.identity,
    addresses: [host],
    port,
    acceptedRole: "worker",
    clock,
    lookup: () => undefined,
    signal: AbortSignal.timeout(10000),
  });
  let firstSocket: import("node:net").Socket | undefined;
  server.on("connection", (socket) => {
    firstSocket ??= socket;
    void live.answer(socket);
  });
  const waitSpy = fakeSetTimeout((ms) => {
    now += ms;
  });
  let droppedAt = -1;
  const safety = AbortSignal.timeout(3000);
  try {
    const err = await join({
      ...joiner,
      own: { ...joiner.own, lan: { host, port: 5432 } },
      line: live.line,
      clock,
      signal: safety,
      lookup: () => undefined,
      async connect(_hosts, p, cancel) {
        if (droppedAt >= 0) throw new Error("gone");
        const socket = connect({ host, port: p, signal: cancel });
        await once(socket, "connect", { signal: cancel });
        return socket;
      },
      showCode() {
        droppedAt = now;
        firstSocket?.destroy();
        server.close();
      },
    }).catch((error: unknown) => error);
    expect(droppedAt).toBe(0);
    expect(safety.aborted).toBe(false);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("invalid");
    expect(now - droppedAt).toBeGreaterThanOrEqual(10000);
    expect(now - droppedAt).toBeLessThan(11000);
  } finally {
    waitSpy.mockRestore();
    live.close();
    firstSocket?.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("pairing succeeds after several exchanges end by their time limit", async () => {
  const inviter = makeDevice("device-a", "hub");
  const joiner = makeDevice("device-b", "worker");
  const server = createServer();
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  let now = 0;
  const clock = () => now;
  const inviterOwn = { ...inviter.own, lan: { host, port } };
  const live = openInvite({
    own: inviterOwn,
    identity: inviter.identity,
    addresses: [host],
    port,
    acceptedRole: "worker",
    clock,
    lookup: () => undefined,
    signal: AbortSignal.timeout(10000),
  });
  server.on("connection", (socket) => void live.answer(socket));
  const waitSpy = fakeSetTimeout((ms) => {
    now += ms;
  });
  let lastTimeout: AbortController | undefined;
  const origTimeout = AbortSignal.timeout.bind(AbortSignal);
  const timeoutSpy = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    if (ms !== 60000) return origTimeout(ms);
    lastTimeout = new AbortController();
    return lastTimeout.signal;
  });
  const origEmit = Reflect.get(TLSSocket.prototype, "emit") as (
    this: TLSSocket,
    ...args: unknown[]
  ) => boolean;
  let attempts = 0;
  let handled = false;
  let currentTimeout: AbortController | undefined;
  let shownCode = "";
  let codeCount = 0;
  const emitSpy = spyOn(TLSSocket.prototype, "emit").mockImplementation(
    function (this: TLSSocket, ...args: unknown[]) {
      const result = Reflect.apply<TLSSocket, unknown[], boolean>(
        origEmit,
        this,
        args,
      );
      const chunk = args[1];
      if (
        !handled &&
        args[0] === "data" &&
        Buffer.isBuffer(chunk) &&
        chunk.subarray(4).toString() === '{"status":"pending"}'
      ) {
        handled = true;
        const target = currentTimeout;
        setImmediate(() => {
          if (attempts < 6) {
            now += 45000;
            target?.abort();
          } else {
            live.confirm(shownCode);
          }
        });
      }
      return result;
    },
  );
  try {
    const joined = await join({
      ...joiner,
      own: { ...joiner.own, lan: { host, port: 5432 } },
      line: live.line,
      clock,
      signal: AbortSignal.timeout(5000),
      lookup: () => undefined,
      async connect(_hosts, p, cancel) {
        attempts++;
        handled = false;
        currentTimeout = lastTimeout;
        const socket = connect({ host, port: p, signal: cancel });
        await once(socket, "connect", { signal: cancel });
        return socket;
      },
      showCode(code) {
        codeCount++;
        shownCode = code;
      },
    });
    expect(joined.peer).toEqual(inviterOwn);
    expect(attempts).toBe(6);
    expect(codeCount).toBe(1);
    expect(now).toBeGreaterThan(200000);
    expect(now).toBeLessThan(300000);
  } finally {
    emitSpy.mockRestore();
    timeoutSpy.mockRestore();
    waitSpy.mockRestore();
    live.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("two short drops far apart do not add up", async () => {
  const inviter = makeDevice("device-a", "hub");
  const joiner = makeDevice("device-b", "worker");
  const server = createServer();
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  let now = 0;
  const clock = () => now;
  const inviterOwn = { ...inviter.own, lan: { host, port } };
  const live = openInvite({
    own: inviterOwn,
    identity: inviter.identity,
    addresses: [host],
    port,
    acceptedRole: "worker",
    clock,
    lookup: () => undefined,
    signal: AbortSignal.timeout(10000),
  });
  const sockets: import("node:net").Socket[] = [];
  server.on("connection", (socket) => {
    sockets.push(socket);
    void live.answer(socket);
  });
  const waitSpy = fakeSetTimeout((ms) => {
    now += ms;
  });
  const origEmit = Reflect.get(TLSSocket.prototype, "emit") as (
    this: TLSSocket,
    ...args: unknown[]
  ) => boolean;
  let attempts = 0;
  let handled = false;
  let shownCode = "";
  const emitSpy = spyOn(TLSSocket.prototype, "emit").mockImplementation(
    function (this: TLSSocket, ...args: unknown[]) {
      const result = Reflect.apply<TLSSocket, unknown[], boolean>(
        origEmit,
        this,
        args,
      );
      const chunk = args[1];
      if (
        !handled &&
        args[0] === "data" &&
        Buffer.isBuffer(chunk) &&
        chunk.subarray(4).toString() === '{"status":"pending"}'
      ) {
        handled = true;
        setImmediate(() => {
          if (attempts === 1 || attempts === 5) {
            if (attempts === 5) now += 60000;
            sockets.at(-1)?.destroy();
          } else {
            live.confirm(shownCode);
          }
        });
      }
      return result;
    },
  );
  try {
    const joined = await join({
      ...joiner,
      own: { ...joiner.own, lan: { host, port: 5432 } },
      line: live.line,
      clock,
      signal: AbortSignal.timeout(5000),
      lookup: () => undefined,
      async connect(_hosts, p, cancel) {
        attempts++;
        handled = false;
        if (
          (attempts >= 2 && attempts <= 4) ||
          (attempts >= 6 && attempts <= 8)
        ) {
          now += 2000;
          throw new Error("drop");
        }
        const socket = connect({ host, port: p, signal: cancel });
        await once(socket, "connect", { signal: cancel });
        return socket;
      },
      showCode(code) {
        shownCode = code;
      },
    });
    expect(joined.peer).toEqual(inviterOwn);
    expect(attempts).toBe(9);
  } finally {
    emitSpy.mockRestore();
    waitSpy.mockRestore();
    for (const socket of sockets) socket.destroy();
    live.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("joining side shows inviter name, granted role, allowed access and fingerprint before saving", async () => {
  const joinerRoot = deviceRoot();
  const inviterDev = makeDevice("device-a", "hub");
  writeMeshNodeConfig(joinerRoot, {
    v: 1,
    enabled: false,
    role: "worker",
    nodeId: "device-b",
    peers: [],
  });
  const server = createServer();
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const stop = new AbortController();
  const live = openInvite({
    own: { ...inviterDev.own, lan: { host, port } },
    identity: inviterDev.identity,
    addresses: [host],
    port,
    acceptedRole: "worker",
    clock: Date.now,
    lookup: () => undefined,
    signal: stop.signal,
  });
  server.on("connection", (socket) => void live.answer(socket));
  let sentLine = false;
  let sentCode = false;
  let joinerOutput = "";
  try {
    await runPair(joinerRoot, false, port, stop.signal, (text, type) => {
      joinerOutput = text;
      if (!sentLine && text.includes("Paste the invite line:")) {
        sentLine = true;
        queueMicrotask(() => type(live.line + "\r"));
      }
      const codeMatch = /inviting device: ([A-Z2-9]{8})/.exec(text);
      if (!sentCode && codeMatch) {
        sentCode = true;
        queueMicrotask(() => live.confirm(codeMatch[1]!));
      }
    });
    const fp = sha256(inviterDev.own.publicKeyPem);
    expect(joinerOutput).toContain("Joining device-a (hub). SHA-256 " + fp);
    expect(joinerOutput).toContain(
      "Accepted by device-a (hub) as worker. SHA-256 " + fp,
    );
    expect(joinerOutput).toContain("status and copy offered files");
    expect(joinerOutput.match(/Paste the invite line:/g)).toHaveLength(1);
    expect(readMeshNodeConfig(joinerRoot).peers).toHaveLength(1);
  } finally {
    live.close();
    stop.abort();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("describePeer strips control characters, bounds length, and restricts role words", () => {
  const peer = makeDevice("bad\x1b[31m\n\x00\u202e" + "x".repeat(100), "hub");
  const text = describePeer(
    { ...peer.own, role: "admin" as JoinPeer["role"] },
    "superuser",
  );
  const shownName = text.slice(0, text.indexOf(" ("));
  expect(shownName.length).toBeLessThanOrEqual(64);
  expect(shownName.endsWith("...")).toBe(true);
  expect(/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(text)).toBe(false);
  expect(text).toContain(" (unknown) as unknown.");
  expect(text).not.toContain("admin");
  expect(text).not.toContain("superuser");
  expect(text).toContain("SHA-256 " + sha256(peer.own.publicKeyPem));
  const exact = describePeer({ ...peer.own, nodeId: "a".repeat(64) }, "worker");
  expect(exact.slice(0, exact.indexOf(" ("))).toBe("a".repeat(64));
  const over = describePeer({ ...peer.own, nodeId: "a".repeat(65) }, "worker");
  expect(over.slice(0, over.indexOf(" ("))).toBe("a".repeat(61) + "...");
});

test("inviting side saves as soon as exchange completes while an idle socket stays open", async () => {
  const root = deviceRoot();
  const joiner = makeDevice("device-b", "worker");
  setupInviter(root, []);
  const stop = new AbortController();
  const waiter = makeLineWaiter();
  let sendCode!: (code: string) => void;
  let inviterOutput = "";
  const inviter = runInviter(root, stop.signal, (text, type) => {
    inviterOutput = text;
    sendCode = type;
    waiter.onPrompt(text);
  });
  const line = await waiter.line;
  const { port } = JSON.parse(
    Buffer.from(line.split(".")[1]!, "base64url").toString(),
  ) as { port: number };
  const idle = connect({ host, port });
  await once(idle, "connect");
  try {
    const joined = await dialJoiner(
      line,
      { ...joiner, own: { ...joiner.own, lan: { host, port: 5432 } } },
      stop.signal,
      (code) => {
        void waiter.prompt.then(() => sendCode(code + "\r"));
      },
    );
    expect(joined.ok).toBe(true);
    let saved = false;
    for (let i = 0; i < 40; i++) {
      if (readMeshNodeConfig(root).peers.length === 1) {
        saved = true;
        break;
      }
      await Bun.sleep(25);
    }
    expect(saved).toBe(true);
    expect(inviterOutput).not.toContain("Closing pairing connections...");
  } finally {
    idle.destroy();
  }
  await inviter;
});

test("closing pairing connections message is printed only when closing takes over a second", async () => {
  const root = deviceRoot();
  const joiner = makeDevice("device-b", "worker");
  setupInviter(root, []);
  const stop = new AbortController();
  const waiter = makeLineWaiter();
  let sendCode!: (code: string) => void;
  let inviterOutput = "";
  const origSetTimeout = globalThis.setTimeout;
  const noticeTimer = Promise.withResolvers<{ fire: () => void }>();
  const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    if (ms === 1000) {
      noticeTimer.resolve({ fire: () => callback(...args) });
      return origSetTimeout(() => undefined, 60000);
    }
    return origSetTimeout(callback, ms, ...args);
  }) as typeof setTimeout);
  const inviter = runInviter(root, stop.signal, (text, type) => {
    inviterOutput = text;
    sendCode = type;
    waiter.onPrompt(text);
  });
  const line = await waiter.line;
  const { port } = JSON.parse(
    Buffer.from(line.split(".")[1]!, "base64url").toString(),
  ) as { port: number };
  const idle = connect({ host, port });
  await once(idle, "connect");
  try {
    const joined = await dialJoiner(
      line,
      { ...joiner, own: { ...joiner.own, lan: { host, port: 5432 } } },
      stop.signal,
      (code) => {
        void waiter.prompt.then(() => sendCode(code + "\r"));
      },
    );
    expect(joined.ok).toBe(true);
    const notice = await noticeTimer.promise;
    expect(inviterOutput).not.toContain("Closing pairing connections...");
    notice.fire();
    expect(inviterOutput).toContain("Closing pairing connections...");
  } finally {
    timerSpy.mockRestore();
    idle.destroy();
  }
  await inviter;
});

test("repair keeps device access and local-network search off and says how to turn them on", async () => {
  const root = deviceRoot();
  const joiner = makeDevice("device-b", "worker");
  const savedPeer: JoinPeer = {
    ...joiner.own,
    role: "worker",
    lan: { host, port: 4321 },
  };
  setupInviter(root, [savedPeer]);
  const stop = new AbortController();
  const waiter = makeLineWaiter();
  let sendCode!: (code: string) => void;
  let inviterOutput = "";
  const inviter = runInviter(root, stop.signal, (text, type) => {
    inviterOutput = text;
    sendCode = type;
    waiter.onPrompt(text);
  });
  const line = await waiter.line;
  const joining = dialJoiner(
    line,
    { ...joiner, own: { ...joiner.own, lan: { host, port: 5432 } } },
    stop.signal,
    (code) => {
      void waiter.prompt.then(() => sendCode(code + "\r"));
    },
  );
  await Promise.all([joining, inviter]);
  const cfg = readMeshNodeConfig(root);
  expect(cfg.enabled).toBe(false);
  expect(cfg.transports.lan.enabled).toBe(false);
  expect(cfg.peers).toEqual([{ ...savedPeer, lan: { host, port: 5432 } }]);
  expect(inviterOutput).toContain("device access");
  expect(inviterOutput).toContain("local-network search");
  expect(inviterOutput).toContain('"enabled": true');
  expect(inviterOutput).toContain(
    '"transports": { "lan": { "enabled": true } }',
  );
  expect(inviterOutput).toContain("mesh-node.json");
});

test("repair keeps only the setting that was off and leaves the other on", async () => {
  for (const [enabled, lanEnabled] of [
    [true, false],
    [false, true],
  ] as const) {
    const root = deviceRoot();
    const joiner = makeDevice("device-b", "worker");
    const savedPeer: JoinPeer = {
      ...joiner.own,
      role: "worker",
      lan: { host, port: 4321 },
    };
    writeMeshNodeConfig(root, {
      v: 1,
      enabled,
      role: "hub",
      nodeId: "device-a",
      transports: { lan: { enabled: lanEnabled } },
      peers: [savedPeer],
    });
    const stop = new AbortController();
    const waiter = makeLineWaiter();
    let sendCode!: (code: string) => void;
    let inviterOutput = "";
    const inviter = runInviter(root, stop.signal, (text, type) => {
      inviterOutput = text;
      sendCode = type;
      waiter.onPrompt(text);
    });
    const line = await waiter.line;
    const joining = dialJoiner(
      line,
      { ...joiner, own: { ...joiner.own, lan: { host, port: 5432 } } },
      stop.signal,
      (code) => {
        void waiter.prompt.then(() => sendCode(code + "\r"));
      },
    );
    await Promise.all([joining, inviter]);
    const cfg = readMeshNodeConfig(root);
    expect(cfg.enabled).toBe(enabled);
    expect(cfg.transports.lan.enabled).toBe(lanEnabled);
    if (!enabled) {
      expect(inviterOutput).toContain("device access");
      expect(inviterOutput).not.toContain("local-network search");
    } else {
      expect(inviterOutput).toContain("local-network search");
      expect(inviterOutput).not.toContain("device access");
    }
  }
});

test("new device pairing still turns device access and local-network search on", async () => {
  const root = deviceRoot();
  const joiner = makeDevice("device-b", "worker");
  setupInviter(root, []);
  const stop = new AbortController();
  const waiter = makeLineWaiter();
  let sendCode!: (code: string) => void;
  const inviter = runInviter(root, stop.signal, (text, type) => {
    sendCode = type;
    waiter.onPrompt(text);
  });
  const line = await waiter.line;
  const joining = dialJoiner(
    line,
    { ...joiner, own: { ...joiner.own, lan: { host, port: 5432 } } },
    stop.signal,
    (code) => {
      void waiter.prompt.then(() => sendCode(code + "\r"));
    },
  );
  await Promise.all([joining, inviter]);
  const cfg = readMeshNodeConfig(root);
  expect(cfg.enabled).toBe(true);
  expect(cfg.transports.lan.enabled).toBe(true);
});

test("first exchange that hangs in connect ends after about 10 s", async () => {
  const inviter = makeDevice("device-a", "hub");
  const joiner = makeDevice("device-b", "worker");
  const live = openInvite({
    own: { ...inviter.own, lan: { host, port: 4321 } },
    identity: inviter.identity,
    addresses: [host],
    port: 4321,
    acceptedRole: "worker",
    clock: Date.now,
    lookup: () => undefined,
    signal: AbortSignal.timeout(10000),
  });
  const origSetTimeout = globalThis.setTimeout;
  const hanging = Promise.withResolvers<{ ms: number; fire: () => void }>();
  const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    if (ms === 10000) {
      hanging.resolve({ ms, fire: () => callback(...args) });
      return origSetTimeout(() => undefined, 60000);
    }
    return origSetTimeout(callback, ms, ...args);
  }) as typeof setTimeout);
  const safety = AbortSignal.timeout(3000);
  let attempts = 0;
  try {
    const attempt = join({
      ...joiner,
      own: { ...joiner.own, lan: { host, port: 5432 } },
      line: live.line,
      clock: Date.now,
      signal: safety,
      lookup: () => undefined,
      connect(_hosts, _p, cancel) {
        attempts++;
        return new Promise<import("node:net").Socket>((_resolve, reject) => {
          cancel.addEventListener(
            "abort",
            () =>
              reject(
                cancel.reason instanceof Error
                  ? cancel.reason
                  : new Error("aborted"),
              ),
            { once: true },
          );
        });
      },
      showCode() {},
    }).catch((error: unknown) => error);
    const timer = await Promise.race([
      hanging.promise,
      new Promise<never>((_resolve, reject) =>
        origSetTimeout(() => reject(new Error("no-10s-timer")), 500),
      ),
    ]);
    expect(timer.ms).toBe(10000);
    timer.fire();
    const err = await attempt;
    expect(safety.aborted).toBe(false);
    expect(attempts).toBe(1);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("invalid");
  } finally {
    timerSpy.mockRestore();
    live.close();
  }
});

test("openLink with an already aborted signal aborts over and settles done promptly", async () => {
  const raw = new PassThrough();
  const socket = new TLSSocket(raw);
  const timer = new AbortController();
  try {
    const link = openLink(
      socket,
      raw,
      AbortSignal.abort(),
      checkedLimits({}, 1000),
    );
    expect(link.over.aborted).toBe(true);
    const outcome = await Promise.race([
      link.done.then(
        () => "resolved",
        () => "rejected",
      ),
      timers
        .setTimeout(500, "pending", { signal: timer.signal })
        .catch(() => "pending"),
    ]);
    expect(outcome).toBe("rejected");
  } finally {
    timer.abort();
    socket.destroy();
    raw.destroy();
  }
});

test("first exchange that connects and stays silent ends after about 10 s", async () => {
  const inviter = makeDevice("device-a", "hub");
  const joiner = makeDevice("device-b", "worker");
  const server = createServer();
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const live = openInvite({
    own: { ...inviter.own, lan: { host, port } },
    identity: inviter.identity,
    addresses: [host],
    port,
    acceptedRole: "worker",
    clock: Date.now,
    lookup: () => undefined,
    signal: AbortSignal.timeout(10000),
  });
  const silentRead = Promise.withResolvers<void>();
  const limits = checkedLimits({ exchangeMs: 60000 }, 5000);
  const silentSockets: import("node:net").Socket[] = [];
  const safety = AbortSignal.timeout(5000);
  server.on("connection", (raw) => {
    silentSockets.push(raw);
    void session(raw, safety, 5000, inviter.identity, (socket) => {
      const link = openLink(socket, raw, safety, limits);
      link.arm(false);
      void link.read(8192).then(
        () => silentRead.resolve(),
        () => undefined,
      );
      return link.done;
    }).closed.catch(() => undefined);
  });
  const origSetTimeout = globalThis.setTimeout;
  const captured: { ms: number; fire: () => void }[] = [];
  const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    if (ms === 10000) {
      captured.push({ ms, fire: () => callback(...args) });
      return origSetTimeout(() => undefined, 60000);
    }
    return origSetTimeout(callback, ms, ...args);
  }) as typeof setTimeout);
  try {
    const attempt = join({
      ...joiner,
      own: { ...joiner.own, lan: { host, port: 5432 } },
      line: live.line,
      clock: Date.now,
      signal: safety,
      lookup: () => undefined,
      async connect(_hosts, p, cancel) {
        const socket = connect({ host, port: p, signal: cancel });
        await once(socket, "connect", { signal: cancel });
        return socket;
      },
      showCode() {},
    }).catch((error: unknown) => error);
    await silentRead.promise;
    expect(captured.length).toBeGreaterThanOrEqual(1);
    captured.at(-1)!.fire();
    const err = await attempt;
    expect(safety.aborted).toBe(false);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("invalid");
  } finally {
    timerSpy.mockRestore();
    for (const socket of silentSockets) socket.destroy();
    live.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("first exchange on a slow link that keeps sending is not cut", async () => {
  const inviter = makeDevice("device-a", "hub");
  const joiner = makeDevice("device-b", "worker");
  const server = createServer();
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  let now = 0;
  const clock = () => now;
  const live = openInvite({
    own: { ...inviter.own, lan: { host, port } },
    identity: inviter.identity,
    addresses: [host],
    port,
    acceptedRole: "worker",
    clock,
    lookup: () => undefined,
    signal: AbortSignal.timeout(10000),
  });
  const connection: { socket?: TLSSocket } = {};
  const pendingChunk = Promise.withResolvers<() => void>();
  const origWrite = Reflect.get(TLSSocket.prototype, "write") as (
    this: TLSSocket,
    ...args: unknown[]
  ) => boolean;
  const writeSpy = spyOn(TLSSocket.prototype, "write").mockImplementation(
    function (this: TLSSocket, ...args: unknown[]) {
      const chunk = args[0];
      if (
        Buffer.isBuffer(chunk) &&
        chunk.subarray(4).toString() === '{"status":"pending"}'
      ) {
        connection.socket = this;
        const firstHalf = chunk.subarray(0, 10);
        const secondHalf = chunk.subarray(10);
        Reflect.apply<TLSSocket, unknown[], boolean>(origWrite, this, [
          firstHalf,
        ]);
        pendingChunk.resolve(() => {
          Reflect.apply<TLSSocket, unknown[], boolean>(origWrite, this, [
            secondHalf,
            ...args.slice(1),
          ]);
        });
        return true;
      }
      return Reflect.apply<TLSSocket, unknown[], boolean>(
        origWrite,
        this,
        args,
      );
    },
  );
  server.on("connection", (socket) => void live.answer(socket));
  const origSetTimeout = globalThis.setTimeout;
  const armed: { ms: number; cleared: boolean }[] = [];
  const entries = new WeakMap<object, { ms: number; cleared: boolean }>();
  const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    if (ms === 10000) {
      const entry = { ms, cleared: false };
      armed.push(entry);
      const handle = origSetTimeout(() => undefined, 60000);
      entries.set(handle, entry);
      return handle;
    }
    return origSetTimeout(callback, ms, ...args);
  }) as typeof setTimeout);
  const origClearTimeout = globalThis.clearTimeout;
  const clearSpy = spyOn(globalThis, "clearTimeout").mockImplementation(
    (handle) => {
      if (handle && typeof handle === "object") {
        const entry = entries.get(handle);
        if (entry) entry.cleared = true;
      }
      return origClearTimeout(handle as Parameters<typeof origClearTimeout>[0]);
    },
  );
  const safety = AbortSignal.timeout(5000);
  try {
    const attempt = join({
      ...joiner,
      own: { ...joiner.own, lan: { host, port: 5432 } },
      line: live.line,
      clock,
      signal: safety,
      lookup: () => undefined,
      async connect(_hosts, p, cancel) {
        const socket = connect({ host, port: p, signal: cancel });
        await once(socket, "connect", { signal: cancel });
        return socket;
      },
      showCode(code) {
        live.confirm(code);
      },
    });
    const sendRest = await pendingChunk.promise;
    for (let i = 0; i < 40 && armed.length < 2; i++) await Bun.sleep(10);
    expect(armed.length).toBeGreaterThanOrEqual(2);
    expect(armed[0]!.cleared).toBe(true);
    now += 6000;
    sendRest();
    const joined = await attempt;
    expect(joined.peer.nodeId).toBe("device-a");
    expect(safety.aborted).toBe(false);
  } finally {
    connection.socket?.destroy();
    clearSpy.mockRestore();
    timerSpy.mockRestore();
    writeSpy.mockRestore();
    live.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("terminal restores mode when setup throws after enabling raw mode", async () => {
  const root = deviceRoot();
  const stdinDesc = Object.getOwnPropertyDescriptor(process, "stdin");
  const calls: boolean[] = [];
  const fakeStdin = Object.assign(new PassThrough(), {
    isRaw: false,
    setRawMode(mode: boolean) {
      calls.push(mode);
      return fakeStdin;
    },
    on(event: string, _listener: unknown) {
      if (event === "data") throw new Error("boom");
      return fakeStdin;
    },
  });
  Object.defineProperty(process, "stdin", {
    value: fakeStdin,
    configurable: true,
    writable: true,
  });
  try {
    await expect(
      pair(root, true, undefined, AbortSignal.timeout(2000)),
    ).rejects.toThrow("boom");
    expect(calls).toEqual([true, false]);
    expect(fakeStdin.listenerCount("data")).toBe(0);
    expect(fakeStdin.listenerCount("end")).toBe(0);
    expect(fakeStdin.listenerCount("close")).toBe(0);
    expect(fakeStdin.listenerCount("error")).toBe(0);
  } finally {
    fakeStdin.destroy();
    if (stdinDesc) Object.defineProperty(process, "stdin", stdinDesc);
  }
});

test("terminal attempts to restore mode when setRawMode(true) throws", async () => {
  const root = deviceRoot();
  const stdinDesc = Object.getOwnPropertyDescriptor(process, "stdin");
  const calls: boolean[] = [];
  const fakeStdin = Object.assign(new PassThrough(), {
    isRaw: false,
    setRawMode(mode: boolean) {
      calls.push(mode);
      if (mode) throw new Error("raw-failed");
      return fakeStdin;
    },
  });
  Object.defineProperty(process, "stdin", {
    value: fakeStdin,
    configurable: true,
    writable: true,
  });
  try {
    await expect(
      pair(root, true, undefined, AbortSignal.timeout(2000)),
    ).rejects.toThrow("raw-failed");
    expect(calls).toEqual([true, false]);
  } finally {
    fakeStdin.destroy();
    if (stdinDesc) Object.defineProperty(process, "stdin", stdinDesc);
  }
});

test("terminal restore failure does not mask pairing error", async () => {
  const root = deviceRoot();
  const stdinDesc = Object.getOwnPropertyDescriptor(process, "stdin");
  const calls: boolean[] = [];
  const fakeStdin = Object.assign(new PassThrough(), {
    isRaw: false,
    setRawMode(mode: boolean) {
      calls.push(mode);
      if (!mode) throw new Error("restore-failed");
      return fakeStdin;
    },
  });
  Object.defineProperty(process, "stdin", {
    value: fakeStdin,
    configurable: true,
    writable: true,
  });
  const stop = new AbortController();
  stop.abort(
    new ForgeFailure({
      code: "UNAVAILABLE",
      message: "Stopped before it finished.",
      retry: "never",
    }),
  );
  try {
    await expect(pair(root, true, undefined, stop.signal)).rejects.toThrow(
      "Stopped before it finished.",
    );
    expect(calls).toEqual([true, false]);
  } finally {
    fakeStdin.destroy();
    if (stdinDesc) Object.defineProperty(process, "stdin", stdinDesc);
  }
});

test("a connection attempt that never settles ends after about 10 s", async () => {
  const inviter = makeDevice("device-a", "hub");
  const joiner = makeDevice("device-b", "worker");
  const server = createServer();
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  let now = 0;
  const clock = () => now;
  const live = openInvite({
    own: { ...inviter.own, lan: { host, port } },
    identity: inviter.identity,
    addresses: [host],
    port,
    acceptedRole: "worker",
    clock,
    lookup: () => undefined,
    signal: AbortSignal.timeout(10000),
  });
  let firstSocket: import("node:net").Socket | undefined;
  server.on("connection", (socket) => {
    firstSocket ??= socket;
    void live.answer(socket);
  });
  const waitSpy = fakeSetTimeout((ms) => {
    now += ms;
  });
  const origSetTimeout = globalThis.setTimeout;
  const hanging = Promise.withResolvers<{
    ms: number;
    fire: () => void;
  }>();
  let droppedAt = -1;
  let attempts = 0;
  const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    if (
      droppedAt >= 0 &&
      typeof ms === "number" &&
      ms > 0 &&
      ms <= 10000 &&
      ms !== 250 &&
      ms !== 5000
    ) {
      hanging.resolve({ ms, fire: () => callback(...args) });
      return origSetTimeout(() => undefined, 60000);
    }
    return origSetTimeout(callback, ms, ...args);
  }) as typeof setTimeout);
  const safety = AbortSignal.timeout(3000);
  try {
    const attempt = join({
      ...joiner,
      own: { ...joiner.own, lan: { host, port: 5432 } },
      line: live.line,
      clock,
      signal: safety,
      lookup: () => undefined,
      async connect(_hosts, p, cancel) {
        attempts++;
        if (attempts > 1) {
          return new Promise<import("node:net").Socket>((_resolve, reject) => {
            cancel.addEventListener(
              "abort",
              () =>
                reject(
                  cancel.reason instanceof Error
                    ? cancel.reason
                    : new Error("aborted"),
                ),
              { once: true },
            );
          });
        }
        const socket = connect({ host, port: p, signal: cancel });
        await once(socket, "connect", { signal: cancel });
        return socket;
      },
      showCode() {
        droppedAt = now;
        firstSocket?.destroy();
        server.close();
      },
    }).catch((error: unknown) => error);
    const timer = await hanging.promise;
    expect(timer.ms).toBe(9750);
    now += timer.ms;
    timer.fire();
    const err = await attempt;
    expect(safety.aborted).toBe(false);
    expect(attempts).toBe(2);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("invalid");
    expect(now - droppedAt).toBe(10000);
  } finally {
    timerSpy.mockRestore();
    waitSpy.mockRestore();
    live.close();
    firstSocket?.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("an attempt that connects and then stays silent ends after about 10 s", async () => {
  const inviter = makeDevice("device-a", "hub");
  const joiner = makeDevice("device-b", "worker");
  const server = createServer();
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  let now = 0;
  const clock = () => now;
  const live = openInvite({
    own: { ...inviter.own, lan: { host, port } },
    identity: inviter.identity,
    addresses: [host],
    port,
    acceptedRole: "worker",
    clock,
    lookup: () => undefined,
    signal: AbortSignal.timeout(10000),
  });
  let handler: (socket: import("node:net").Socket) => Promise<void> =
    live.answer;
  let firstSocket: import("node:net").Socket | undefined;
  const silentSockets: import("node:net").Socket[] = [];
  server.on("connection", (socket) => {
    firstSocket ??= socket;
    void handler(socket);
  });
  const waitSpy = fakeSetTimeout((ms) => {
    now += ms;
  });
  let droppedAt = -1;
  let attempts = 0;
  const origSetTimeout = globalThis.setTimeout;
  const captured: { ms: number; fire: () => void }[] = [];
  const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    if (
      droppedAt >= 0 &&
      typeof ms === "number" &&
      ms > 0 &&
      ms <= 10000 &&
      ms !== 250 &&
      ms !== 5000
    ) {
      captured.push({ ms, fire: () => callback(...args) });
      return origSetTimeout(() => undefined, 60000);
    }
    return origSetTimeout(callback, ms, ...args);
  }) as typeof setTimeout);
  const silentRead = Promise.withResolvers<void>();
  const limits = checkedLimits({ exchangeMs: 60000 }, 5000);
  const safety = AbortSignal.timeout(5000);
  try {
    const attempt = join({
      ...joiner,
      own: { ...joiner.own, lan: { host, port: 5432 } },
      line: live.line,
      clock,
      signal: safety,
      lookup: () => undefined,
      async connect(_hosts, p, cancel) {
        attempts++;
        const socket = connect({ host, port: p, signal: cancel });
        await once(socket, "connect", { signal: cancel });
        return socket;
      },
      showCode() {
        droppedAt = now;
        handler = async (raw) => {
          silentSockets.push(raw);
          await session(raw, safety, 5000, inviter.identity, (socket) => {
            const link = openLink(socket, raw, safety, limits);
            link.arm(false);
            void link.read(8192).then(
              () => silentRead.resolve(),
              () => undefined,
            );
            return link.done;
          }).closed.catch(() => undefined);
        };
        firstSocket?.destroy();
      },
    }).catch((error: unknown) => error);
    await silentRead.promise;
    expect(captured).toHaveLength(1);
    const timer = captured[0]!;
    expect(timer.ms).toBe(9750);
    now += timer.ms;
    timer.fire();
    const err = await attempt;
    expect(safety.aborted).toBe(false);
    expect(attempts).toBe(2);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("invalid");
    expect(now - droppedAt).toBe(10000);
  } finally {
    timerSpy.mockRestore();
    waitSpy.mockRestore();
    for (const socket of silentSockets) socket.destroy();
    live.close();
    firstSocket?.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("a person who needs four and a half minutes over several exchanges still pairs", async () => {
  const inviter = makeDevice("device-a", "hub");
  const joiner = makeDevice("device-b", "worker");
  const server = createServer();
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  let now = 0;
  const clock = () => now;
  const inviterOwn = { ...inviter.own, lan: { host, port } };
  const live = openInvite({
    own: inviterOwn,
    identity: inviter.identity,
    addresses: [host],
    port,
    acceptedRole: "worker",
    clock,
    lookup: () => undefined,
    signal: AbortSignal.timeout(10000),
  });
  server.on("connection", (socket) => void live.answer(socket));
  const waitSpy = fakeSetTimeout((ms) => {
    now += ms;
  });
  let lastTimeout: AbortController | undefined;
  const origTimeout = AbortSignal.timeout.bind(AbortSignal);
  const timeoutSpy = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    if (ms !== 60000) return origTimeout(ms);
    lastTimeout = new AbortController();
    return lastTimeout.signal;
  });
  const origEmit = Reflect.get(TLSSocket.prototype, "emit") as (
    this: TLSSocket,
    ...args: unknown[]
  ) => boolean;
  let attempts = 0;
  let handled = false;
  let currentTimeout: AbortController | undefined;
  let shownCode = "";
  let codeCount = 0;
  const emitSpy = spyOn(TLSSocket.prototype, "emit").mockImplementation(
    function (this: TLSSocket, ...args: unknown[]) {
      const result = Reflect.apply<TLSSocket, unknown[], boolean>(
        origEmit,
        this,
        args,
      );
      const chunk = args[1];
      if (
        !handled &&
        args[0] === "data" &&
        Buffer.isBuffer(chunk) &&
        chunk.subarray(4).toString() === '{"status":"pending"}'
      ) {
        handled = true;
        const target = currentTimeout;
        setImmediate(() => {
          if (attempts < 7) {
            now += 45000;
            target?.abort();
          } else {
            live.confirm(shownCode);
          }
        });
      }
      return result;
    },
  );
  try {
    const joined = await join({
      ...joiner,
      own: { ...joiner.own, lan: { host, port: 5432 } },
      line: live.line,
      clock,
      signal: AbortSignal.timeout(5000),
      lookup: () => undefined,
      async connect(_hosts, p, cancel) {
        attempts++;
        handled = false;
        currentTimeout = lastTimeout;
        const socket = connect({ host, port: p, signal: cancel });
        await once(socket, "connect", { signal: cancel });
        return socket;
      },
      showCode(code) {
        codeCount++;
        shownCode = code;
      },
    });
    expect(joined.peer).toEqual(inviterOwn);
    expect(attempts).toBe(7);
    expect(codeCount).toBe(1);
    expect(now).toBeGreaterThanOrEqual(270000);
    expect(now).toBeLessThan(300000);
  } finally {
    emitSpy.mockRestore();
    timeoutSpy.mockRestore();
    waitSpy.mockRestore();
    live.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("inviting side hands done answer to socket before saving", async () => {
  const root = deviceRoot();
  const joiner = makeDevice("device-b", "worker");
  setupInviter(root, []);
  const order: string[] = [];
  const origWriteConfig = meshConfig.writeMeshNodeConfig;
  const writeConfigSpy = spyOn(
    meshConfig,
    "writeMeshNodeConfig",
  ).mockImplementation((target, cfg) => {
    if (
      typeof cfg === "object" &&
      cfg !== null &&
      "peers" in cfg &&
      Array.isArray(cfg.peers) &&
      cfg.peers.length === 1
    )
      order.push("save");
    return origWriteConfig(target, cfg);
  });
  const doneHeld = Promise.withResolvers<() => void>();
  const origWrite = Reflect.get(TLSSocket.prototype, "write") as (
    this: TLSSocket,
    ...args: unknown[]
  ) => boolean;
  const writeSpy = spyOn(TLSSocket.prototype, "write").mockImplementation(
    function (this: TLSSocket, ...args: unknown[]) {
      const chunk = args[0];
      if (
        Buffer.isBuffer(chunk) &&
        chunk.subarray(4).toString().startsWith('{"status":"done"')
      ) {
        doneHeld.resolve(() => {
          Reflect.apply<TLSSocket, unknown[], boolean>(origWrite, this, args);
        });
        return true;
      }
      return Reflect.apply<TLSSocket, unknown[], boolean>(
        origWrite,
        this,
        args,
      );
    },
  );
  const stop = new AbortController();
  const waiter = makeLineWaiter();
  let sendCode!: (code: string) => void;
  try {
    const inviter = runInviter(root, stop.signal, (text, type) => {
      sendCode = type;
      waiter.onPrompt(text);
    });
    const line = await waiter.line;
    const joining = dialJoiner(
      line,
      { ...joiner, own: { ...joiner.own, lan: { host, port: 5432 } } },
      stop.signal,
      (code) => {
        void waiter.prompt.then(() => sendCode(code + "\r"));
      },
    );
    const releaseDone = await doneHeld.promise;
    await Bun.sleep(50);
    expect(order).toEqual([]);
    expect(readMeshNodeConfig(root).peers).toEqual([]);
    order.push("answer");
    releaseDone();
    const [joined] = await Promise.all([joining, inviter]);
    expect(joined.ok).toBe(true);
    expect(order).toEqual(["answer", "save"]);
    expect(readMeshNodeConfig(root).peers).toHaveLength(1);
  } finally {
    writeSpy.mockRestore();
    writeConfigSpy.mockRestore();
  }
});

test("device names differing only by case conflict", () => {
  const a = makeDevice("Device-A", "hub").own;
  const b = makeDevice("Device-B", "worker").own;
  const c = makeDevice("device-b", "worker").own;
  const d = makeDevice("Dev", "worker").own;
  const e = makeDevice("dev", "worker").own;
  const f = makeDevice("DEv", "worker").own;
  expect(() => trustedPeer(a, [], { ...c, nodeId: "device-a" })).toThrow(
    "This device name or key is already in use.",
  );
  expect(() => trustedPeer(a, [b], c)).toThrow(
    "This device name or key is already in use.",
  );
  expect(() => trustedPeer(a, [b], { ...b, nodeId: "device-b" })).toThrow(
    "This device name or key is already in use.",
  );
  expect(() => trustedPeer(a, [d, e], f)).toThrow(
    "This device name or key is already in use.",
  );
});

test("already trusted Dev pairs again beside dev and updates its port", async () => {
  const root = deviceRoot();
  const devUpper = makeDevice("Dev", "worker");
  const devLower = makeDevice("dev", "worker");
  const savedUpper: JoinPeer = {
    ...devUpper.own,
    lan: { host, port: 4321 },
  };
  const savedLower: JoinPeer = {
    ...devLower.own,
    lan: { host, port: 4322 },
  };
  setupInviter(root, [savedUpper, savedLower]);
  const stop = new AbortController();
  const waiter = makeLineWaiter();
  let sendCode!: (code: string) => void;
  const inviter = runInviter(root, stop.signal, (text, type) => {
    sendCode = type;
    waiter.onPrompt(text);
  });
  const line = await waiter.line;
  const joining = dialJoiner(
    line,
    { ...devUpper, own: { ...devUpper.own, lan: { host, port: 5432 } } },
    stop.signal,
    (code) => {
      void waiter.prompt.then(() => sendCode(code + "\r"));
    },
  );
  const [joined] = await Promise.all([joining, inviter]);
  expect(joined.ok).toBe(true);
  expect(readMeshNodeConfig(root).peers).toEqual([
    { ...savedUpper, lan: { host, port: 5432 } },
    savedLower,
  ]);
});

test("device named laptop pairs again with a trusted Laptop", async () => {
  const root = deviceRoot();
  const laptopUpper = makeDevice("Laptop", "worker");
  const savedPeer: JoinPeer = {
    ...laptopUpper.own,
    lan: { host, port: 4321 },
  };
  writeMeshNodeConfig(root, {
    v: 1,
    enabled: false,
    role: "hub",
    nodeId: "laptop",
    peers: [savedPeer],
  });
  const stop = new AbortController();
  const waiter = makeLineWaiter();
  let sendCode!: (code: string) => void;
  const inviter = runInviter(root, stop.signal, (text, type) => {
    sendCode = type;
    waiter.onPrompt(text);
  });
  const line = await waiter.line;
  const joining = dialJoiner(
    line,
    {
      ...laptopUpper,
      own: { ...laptopUpper.own, lan: { host, port: 5433 } },
    },
    stop.signal,
    (code) => {
      void waiter.prompt.then(() => sendCode(code + "\r"));
    },
  );
  const [joined] = await Promise.all([joining, inviter]);
  expect(joined.ok).toBe(true);
  expect(readMeshNodeConfig(root).peers).toEqual([
    { ...savedPeer, lan: { host, port: 5433 } },
  ]);
});
