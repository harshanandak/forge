import assert from "node:assert/strict";
import {
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";
import { getEventListeners, once } from "node:events";
import { createServer as listen, connect as dial, Socket } from "node:net";
import { Duplex, duplexPair } from "node:stream";
import {
  setImmediate as tick,
  setTimeout as delay,
} from "node:timers/promises";
import { connect, createServer, type TLSSocket } from "node:tls";
import { meshCertificate } from "../../src/assembly/mesh-certificate.ts";
import {
  acceptMeshExchange,
  createMeshExchange,
  type MeshAnswer,
  type MeshExchangeChannel,
  type MeshLimits,
} from "../../src/assembly/mesh-exchange.ts";
import { createMeshSession } from "../../src/assembly/mesh-session.ts";
import type { exchangeTelemetry } from "../../src/assembly/mesh-telemetry-exchange.ts";
import { openMesh } from "../../src/assembly/node-mesh.ts";
import {
  meshCallerTranscript,
  signMeshProof,
} from "../../src/ports/node-mesh.ts";

type TelemetryChannel = Parameters<typeof exchangeTelemetry>[0];
const checks: { name: string; run: () => void | Promise<void> }[] = [];
function check(name: string, run: () => void | Promise<void>) {
  checks.push({ name, run });
}
const failure = { message: "Mesh session failed" };
const hub = generateKeyPairSync("ed25519");
const worker = generateKeyPairSync("ed25519");
const stranger = generateKeyPairSync("ed25519");
const target = { role: "hub", publicKey: hub.publicKey } as const;
const self = {
  nodeId: "laptop",
  role: "worker",
  privateKey: worker.privateKey,
} as const;
const { signal } = new AbortController();
const bytes = (text: string) => Buffer.from(text);
const never = () => new Promise<Uint8Array>(() => undefined);

function linkedPair() {
  const [a, b] = duplexPair();
  a.once("close", () => b.destroy());
  b.once("close", () => a.destroy());
  return [a, b] as const;
}
function answering(
  duplex: Duplex,
  handle: MeshAnswer["handle"] = (request) => request,
  limits: MeshLimits = {},
  cancel = signal,
) {
  const calls: string[] = [];
  const done = acceptMeshExchange(
    duplex,
    {
      role: "hub",
      privateKey: hub.privateKey,
      lookup: (nodeId) =>
        nodeId === "laptop"
          ? { role: "worker", publicKey: worker.publicKey }
          : undefined,
      handle(request, peer, over) {
        calls.push(`${peer.nodeId}:${peer.role}:${request.length}`);
        return handle(request, peer, over);
      },
    },
    cancel,
    1000,
    limits,
  );
  void done.catch(() => undefined);
  return { calls, done };
}
function pair(
  handle?: MeshAnswer["handle"],
  limits?: MeshLimits,
  cancel?: AbortSignal,
) {
  const [a, b] = linkedPair();
  return { a, b, ...answering(b, handle, limits, cancel) };
}
function verified<T>(
  duplex: Duplex,
  use: (channel: MeshExchangeChannel) => Promise<T>,
  limits?: MeshLimits,
  cancel = signal,
) {
  return openMesh(
    target,
    [
      {
        kind: "tailscale",
        probe: () => Promise.resolve(true),
        connect: () => createMeshExchange(duplex, cancel, 1000, limits),
      },
    ],
    cancel,
    async (channel) => {
      await channel.authenticate(self, target, signal);
      return use(channel);
    },
  );
}
function frame(data: Uint8Array, size = data.length) {
  const head = Buffer.from([0, 0, 0, 0]);
  head.writeUInt32BE(size);
  return Buffer.concat([head, data]);
}
function bindingOf(socket: TLSSocket) {
  return socket
    .exportKeyingMaterial(32, "EXPORTER-Channel-Binding", Buffer.alloc(0))
    .toString("base64url");
}
interface Change {
  key?: KeyObject;
  nodeId?: string;
  role?: "hub";
  binding?: string;
  nonce?: Uint8Array;
  answeringKey?: KeyObject;
}
async function rawCaller(duplex: Duplex) {
  const socket = connect({ socket: duplex, rejectUnauthorized: false });
  socket.on("error", () => undefined);
  await once(socket, "secureConnect");
  const received: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => received.push(chunk));
  const total = () => Buffer.concat(received);
  async function until(size: number) {
    while (total().length < size) await tick();
  }
  socket.write(Buffer.concat([Buffer.from([1]), randomBytes(32)]));
  await until(97);
  const fresh = total().subarray(65);
  const binding = bindingOf(socket);
  function claim(change: Change = {}) {
    const { nodeId = "laptop", key = worker.privateKey } = change;
    const text = meshCallerTranscript(
      {
        nodeId,
        role: change.role ?? "worker",
        publicKey: createPublicKey(key),
      },
      change.answeringKey ?? hub.publicKey,
      change.binding ?? binding,
      change.nonce ?? fresh,
    );
    return Buffer.concat([sign(null, text, key), bytes(nodeId)]);
  }
  async function enter() {
    socket.write(frame(claim()));
    await until(101);
  }
  return { socket, fresh, claim, enter, total, until };
}
function rawAnswer(
  reply: (socket: TLSSocket) => void = () => undefined,
  key = hub.privateKey,
) {
  const [a, b] = linkedPair();
  const messages: Buffer[] = [];
  const server = createServer(meshCertificate(), (socket) => {
    socket.on("error", () => undefined).on("end", () => socket.end());
    socket.on("data", (message: Buffer) => {
      messages.push(message);
      if (messages.length === 2) return socket.write(frame(bytes("")));
      if (messages.length > 2) return reply(socket);
      const proof = signMeshProof(
        { binding: bindingOf(socket) },
        "hub",
        key,
        message.subarray(1),
      );
      return socket.write(
        Buffer.concat([Buffer.from([2]), proof, randomBytes(32)]),
      );
    });
  });
  server.emit("connection", b);
  return { a, b, messages };
}
async function refused(session: ReturnType<typeof pair>, calls: string[] = []) {
  await assert.rejects(session.done, failure);
  assert(session.b.destroyed);
  await tick();
  assert.deepEqual(session.calls, calls);
  session.a.destroy();
}

const limit = 70_000;
const sizes = [0, 1, limit, 0, 5, limit];
const expected = sizes.map((size) => `laptop:worker:${size}`);
async function exchangeAll(channel: MeshExchangeChannel) {
  const shaped: TelemetryChannel = channel;
  for (const size of sizes) {
    const request = randomBytes(size);
    assert.deepEqual(await shaped.exchange(request, signal), request);
  }
}
check("two verified devices exchange many messages in memory", async () => {
  const session = pair(undefined, { messageBytes: limit });
  await verified(session.a, exchangeAll, { messageBytes: limit });
  await session.done;
  assert.deepEqual(session.calls, expected);
  assert(session.a.destroyed && session.b.destroyed);
});
check("two verified devices exchange many messages over loopback", async () => {
  const accepted = Promise.withResolvers<ReturnType<typeof answering>>();
  const server = listen((socket) =>
    accepted.resolve(answering(socket, undefined, { messageBytes: limit })),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const socket = dial(address.port, "127.0.0.1");
  await once(socket, "connect");
  const session = await accepted.promise;
  server.close();
  await verified(socket, exchangeAll, { messageBytes: limit });
  await session.done;
  assert.deepEqual(session.calls, expected);
  assert(socket.destroyed);
});
check(
  "the default limit carries one mebibyte and refuses to send one byte more",
  async () => {
    const session = pair();
    const full = Buffer.alloc(1024 * 1024, 7);
    const work = verified(session.a, async (channel) => {
      assert.deepEqual(await channel.exchange(full, signal), full);
      await channel.exchange(Buffer.concat([full, bytes("x")]), signal);
    });
    await assert.rejects(work, failure);
    assert.equal(session.calls.length, 1);
    await session.done.catch(() => undefined);
  },
);
check("every timer is cleared when a session ends", async () => {
  const { setTimeout: start, clearTimeout: clear } = globalThis;
  const started = new Set<unknown>();
  globalThis.setTimeout = ((run: () => void, ms: number) => {
    const timer = start(run, ms);
    started.add(timer);
    return timer;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((timer: NodeJS.Timeout) => {
    started.delete(timer);
    clear(timer);
  }) as typeof clearTimeout;
  try {
    const session = pair();
    await verified(session.a, exchangeAll);
    await session.done;
    assert.equal(started.size, 0);
  } finally {
    Object.assign(globalThis, { setTimeout: start, clearTimeout: clear });
  }
});
check("messages split into single bytes arrive whole", async () => {
  const session = pair();
  const caller = await rawCaller(session.a);
  async function drip(message: Buffer) {
    for (const byte of message) {
      caller.socket.write(Buffer.from([byte]));
      await tick();
    }
  }
  await drip(frame(caller.claim()));
  await caller.until(101);
  await drip(frame(bytes("split")));
  await caller.until(110);
  assert.deepEqual(caller.total().subarray(101), frame(bytes("split")));
  caller.socket.end();
  await session.done;
  session.a.destroy();
});

async function reservations(
  work: () => Promise<void>,
  notice: (size: number) => void = () => undefined,
) {
  const reserve = Buffer.alloc.bind(Buffer);
  const reserved: number[] = [];
  Buffer.alloc = (size: number) => {
    reserved.push(size);
    notice(size);
    return reserve(size);
  };
  try {
    await work();
  } finally {
    Buffer.alloc = reserve;
  }
  return reserved;
}
for (const step of ["claim", "request"])
  check(
    `an oversized ${step} is refused before its memory is reserved`,
    async () => {
      const session = pair(undefined, { messageBytes: 5000 });
      const caller = await rawCaller(session.a);
      if (step === "request") await caller.enter();
      const size = step === "claim" ? 1025 : 5001;
      const reserved = await reservations(async () => {
        caller.socket.write(frame(bytes(""), size));
        await refused(session);
      });
      assert(!reserved.includes(size));
    },
  );
check(
  "an oversized reply is refused before its memory is reserved",
  async () => {
    const fake = rawAnswer((socket) => socket.write(frame(bytes(""), 5001)));
    const work = (channel: MeshExchangeChannel) =>
      reservations(() =>
        assert.rejects(channel.exchange(bytes("x"), signal), failure),
      );
    const reserved = await verified(fake.a, work, { messageBytes: 5000 });
    assert(!reserved.includes(5001));
    fake.b.destroy();
  },
);
check("a handler reply over the limit is never sent", async () => {
  const session = pair(() => Buffer.alloc(11), { messageBytes: 10 });
  const caller = await rawCaller(session.a);
  await caller.enter();
  caller.socket.write(frame(bytes("x")));
  await refused(session, ["laptop:worker:1"]);
  assert.equal(caller.total().length, 101);
});
check("a message limit that is not a whole number is refused", async () => {
  for (const messageBytes of [Number.NaN, -1, 1.5, 2 ** 32]) {
    const [a, b] = linkedPair();
    await assert.rejects(createMeshExchange(a, signal, 50, { messageBytes }), {
      message: "Invalid mesh message limit",
    });
    a.destroy();
    b.destroy();
  }
});

type Caller = Awaited<ReturnType<typeof rawCaller>>;
const claims: Record<string, (caller: Caller) => Buffer> = {
  "data before the claim": () => frame(bytes("x".repeat(80))),
  "an unknown node": ({ claim }) =>
    frame(claim({ key: stranger.privateKey, nodeId: "nobody" })),
  "a wrong key": ({ claim }) => frame(claim({ key: stranger.privateKey })),
  "a wrong role": ({ claim }) => frame(claim({ role: "hub" })),
  "a signature for another TLS session": ({ claim }) =>
    frame(claim({ binding: "other" })),
  "a signature for another nonce": ({ claim }) =>
    frame(claim({ nonce: randomBytes(32) })),
  "a signature for another answering device": ({ claim }) =>
    frame(claim({ answeringKey: stranger.publicKey })),
  "the answering side's own signature": ({ total }) =>
    frame(Buffer.concat([total().subarray(1, 65), bytes("laptop")])),
  "a claim followed by extra bytes": ({ claim }) =>
    Buffer.concat([frame(claim()), bytes("x")]),
};
for (const [kind, message] of Object.entries(claims))
  check(`${kind} is refused without a reason or a handler call`, async () => {
    const session = pair();
    const caller = await rawCaller(session.a);
    caller.socket.write(message(caller));
    await refused(session);
    assert.equal(caller.total().length, 97);
  });
check("a claim recorded in one session is refused in the next", async () => {
  const first = pair();
  const recorded = await rawCaller(first.a);
  const claim = recorded.claim();
  await recorded.enter();
  recorded.socket.end();
  await first.done;
  first.a.destroy();
  const second = pair();
  const caller = await rawCaller(second.a);
  assert.notDeepEqual(caller.fresh, recorded.fresh);
  caller.socket.write(frame(claim));
  await refused(second);
});
check(
  "the caller's signed text has its own label and every bound value",
  () => {
    const nonce = randomBytes(32);
    const text = meshCallerTranscript(
      { nodeId: "laptop", role: "worker", publicKey: worker.publicKey },
      hub.publicKey,
      "session",
      nonce,
    );
    const der = (key: KeyObject) =>
      key.export({ format: "der", type: "spki" }).toString("base64");
    assert.deepEqual(JSON.parse(text.toString()), [
      "forge-mesh-caller-v1",
      "laptop",
      "worker",
      "session",
      der(worker.publicKey),
      der(hub.publicKey),
      nonce.toString("base64"),
    ]);
  },
);

check("exchange before authenticate throws and sends nothing", async () => {
  const fake = rawAnswer();
  const channel = await createMeshExchange(fake.a, signal, 1000);
  await channel.prove(randomBytes(32), signal);
  await assert.rejects(channel.exchange(bytes("x"), signal), failure);
  await delay(20);
  assert(fake.a.destroyed);
  assert.equal(fake.messages.length, 1);
  fake.b.destroy();
});
check(
  "authenticate before the answering proof throws and sends nothing",
  async () => {
    const fake = rawAnswer();
    const channel = await createMeshExchange(fake.a, signal, 1000);
    await assert.rejects(channel.authenticate(self, target, signal), failure);
    await delay(20);
    assert(fake.a.destroyed);
    assert.equal(fake.messages.length, 0);
    fake.b.destroy();
  },
);
check("a second authentication closes the session", async () => {
  const session = pair();
  await verified(session.a, async (channel) => {
    await assert.rejects(channel.authenticate(self, target, signal), failure);
    assert(session.a.destroyed);
    await assert.rejects(channel.exchange(bytes("x"), signal), failure);
  });
  assert.deepEqual(session.calls, []);
});
check(
  "a second request in the same packet closes the session unhandled",
  async () => {
    const session = pair();
    const caller = await rawCaller(session.a);
    await caller.enter();
    const request = frame(bytes("x"));
    caller.socket.write(Buffer.concat([request, request]));
    await refused(session);
  },
);
check(
  "a second request before the reply closes the session and stops the handler",
  async () => {
    let stopped = false;
    const session = pair((_, _peer, over) => {
      over.addEventListener("abort", () => (stopped = true));
      return never();
    });
    const caller = await rawCaller(session.a);
    await caller.enter();
    caller.socket.write(frame(bytes("x")));
    while (!session.calls.length) await tick();
    caller.socket.write(frame(bytes("x")));
    await refused(session, ["laptop:worker:1"]);
    assert(stopped);
  },
);
check("two exchanges at once close the session", async () => {
  const session = pair();
  await verified(session.a, async (channel) => {
    const both = [1, 2].map(() => channel.exchange(bytes("x"), signal));
    for (const result of await Promise.allSettled(both))
      assert.equal(result.status, "rejected");
    assert(session.a.destroyed);
  });
});
check("extra bytes in the reply's packet close the session", async () => {
  const fake = rawAnswer((socket) =>
    socket.write(Buffer.concat([frame(bytes("ok")), bytes("!")])),
  );
  const work = verified(fake.a, (channel) =>
    channel.exchange(bytes("x"), signal),
  );
  await assert.rejects(work, failure);
  fake.b.destroy();
});
check("extra bytes after a reply close the session", async () => {
  const fake = rawAnswer((socket) => {
    socket.write(frame(bytes("ok")));
    setTimeout(() => socket.write(bytes("!")), 20);
  });
  await verified(fake.a, async (channel) => {
    const reply = await channel.exchange(bytes("x"), signal);
    assert.deepEqual(reply, bytes("ok"));
    while (!fake.a.destroyed) await tick();
    await assert.rejects(channel.exchange(bytes("x"), signal), failure);
  });
  fake.b.destroy();
});

check(
  "a failed answering proof stops openMesh before the caller's identity is sent",
  async () => {
    const fake = rawAnswer(undefined, stranger.privateKey);
    const work = verified(fake.a, () => Promise.resolve());
    await assert.rejects(work, /PEER_IDENTITY_MISMATCH/);
    await delay(20);
    assert.equal(fake.messages.length, 1);
    assert(fake.a.destroyed);
    fake.b.destroy();
  },
);
check("authenticate itself refuses a failed answering proof", async () => {
  const fake = rawAnswer(undefined, stranger.privateKey);
  const channel = await createMeshExchange(fake.a, signal, 1000);
  await channel.prove(randomBytes(32), signal);
  await assert.rejects(channel.authenticate(self, target, signal), failure);
  await delay(20);
  assert.equal(fake.messages.length, 1);
  assert(fake.a.destroyed);
  fake.b.destroy();
});
check(
  "a middle machine ending TLS on both sides gets no identity and no data",
  async () => {
    const session = pair();
    const upstream = connect({ socket: session.a, rejectUnauthorized: false });
    upstream.on("error", () => undefined);
    await once(upstream, "secureConnect");
    const [a, b] = linkedPair();
    const seen: Buffer[] = [];
    const middle = createServer(meshCertificate(), (socket) => {
      socket.on("error", () => undefined);
      upstream.on("data", (chunk: Buffer) => socket.write(chunk));
      socket.on("data", (chunk: Buffer) => {
        seen.push(chunk);
        upstream.write(chunk);
      });
    });
    middle.emit("connection", b);
    const work = verified(a, (channel) =>
      channel.exchange(bytes("secret"), signal),
    );
    await assert.rejects(work, /PEER_IDENTITY_MISMATCH/);
    await delay(20);
    assert.equal(Buffer.concat(seen).length, 33);
    upstream.end();
    await refused(session);
    b.destroy();
  },
);
check(
  "a caller that only checks proofs cannot use an exchange session",
  async () => {
    const session = pair();
    const channel = await createMeshSession(session.a, signal, 1000);
    const proof = Promise.resolve(channel.prove(randomBytes(32), signal));
    await assert.rejects(proof, failure);
    await refused(session);
  },
);

for (const step of ["claim", "request"])
  check(
    `slow bytes of a ${step} do not extend the exchange limit`,
    async () => {
      const session = pair(undefined, { exchangeMs: 100, idleMs: 60_000 });
      const caller = await rawCaller(session.a);
      if (step === "request") await caller.enter();
      const started = performance.now();
      caller.socket.write(frame(bytes(""), 200));
      const drip = setInterval(() => caller.socket.write(bytes("x")), 20);
      await refused(session);
      clearInterval(drip);
      assert(performance.now() - started < 1500);
    },
  );
check("an idle caller is closed", async () => {
  const session = pair(undefined, { idleMs: 50 });
  const caller = await rawCaller(session.a);
  await caller.enter();
  await refused(session);
});
check("an unused calling side closes itself", async () => {
  const fake = rawAnswer();
  const wait = async () => {
    while (!fake.a.destroyed) await delay(5);
  };
  await verified(fake.a, wait, { idleMs: 50 });
  fake.b.destroy();
});
check(
  "a caller that never reads its reply is closed at the exchange limit",
  async () => {
    const [a, b] = linkedPair();
    const held = gated(b);
    const reply = () => {
      held.stall();
      return Buffer.alloc(1024 * 1024);
    };
    const limits = { exchangeMs: 100, idleMs: 60_000 };
    const session = {
      a,
      b: held.gate,
      ...answering(held.gate, reply, limits),
    };
    const caller = await rawCaller(a);
    await caller.enter();
    caller.socket.write(frame(bytes("x")));
    await refused(session, ["laptop:worker:1"]);
  },
);
check(
  "a request that ends after its limit never reaches the handler",
  async () => {
    const session = pair(undefined, { exchangeMs: 150, idleMs: 60_000 });
    const caller = await rawCaller(session.a);
    await caller.enter();
    const request = frame(bytes("xy"));
    caller.socket.write(request.subarray(0, 5));
    await delay(50);
    const end = performance.now() + 250;
    session.b.prependOnceListener("data", () => {
      while (performance.now() < end) continue;
    });
    caller.socket.write(request.subarray(5));
    await refused(session);
  },
);
check("a silent answering side ends the exchange at its limit", async () => {
  const fake = rawAnswer();
  const work = verified(
    fake.a,
    (channel) => channel.exchange(bytes("x"), signal),
    { exchangeMs: 100 },
  );
  await assert.rejects(work, failure);
  assert(fake.a.destroyed);
  fake.b.destroy();
});
const handlers: Record<string, MeshAnswer["handle"]> = {
  throws() {
    throw new Error("secret detail");
  },
  rejects: () => Promise.reject(new Error("secret detail")),
  hangs: never,
  "returns text": () => "text" as unknown as Uint8Array,
  "blocks past the limit"() {
    const end = performance.now() + 250;
    while (performance.now() < end) continue;
    return bytes("late");
  },
};
for (const [kind, handle] of Object.entries(handlers))
  check(
    `a handler that ${kind} closes the session and leaks nothing`,
    async () => {
      const session = pair(handle, { exchangeMs: 150 });
      const caller = await rawCaller(session.a);
      await caller.enter();
      caller.socket.write(frame(bytes("x")));
      await refused(session, ["laptop:worker:1"]);
      assert.equal(caller.total().length, 101);
    },
  );

for (const kind of ["request", "session"])
  check(
    `cancelling the ${kind} during an exchange closes both sides`,
    async () => {
      const control = new AbortController();
      const session = pair(() => {
        control.abort();
        return never();
      });
      const [request, whole] =
        kind === "request"
          ? [control.signal, signal]
          : [signal, control.signal];
      const work = verified(
        session.a,
        (channel) => channel.exchange(bytes("x"), request),
        {},
        whole,
      );
      await assert.rejects(work);
      await assert.rejects(session.done, failure);
      assert(session.a.destroyed && session.b.destroyed);
    },
  );
check("an already cancelled exchange sends nothing", async () => {
  const session = pair();
  const work = verified(session.a, (channel) =>
    channel.exchange(bytes("x"), AbortSignal.abort()),
  );
  await assert.rejects(work, failure);
  await session.done.catch(() => undefined);
  assert.deepEqual(session.calls, []);
});
for (const side of ["request", "reply"])
  check(
    `a ${side} that arrives just before cancellation is not used`,
    async () => {
      const control = new AbortController();
      const cancel = (size: number) => {
        if (size === 4321) queueMicrotask(() => control.abort());
      };
      const data = Buffer.alloc(4321);
      if (side === "request") {
        const session = pair(undefined, {}, control.signal);
        const caller = await rawCaller(session.a);
        await caller.enter();
        await reservations(async () => {
          caller.socket.write(frame(data));
          await refused(session);
        }, cancel);
        return;
      }
      const fake = rawAnswer((socket) => socket.write(frame(data)));
      await verified(fake.a, (channel) =>
        reservations(
          () =>
            assert.rejects(
              channel.exchange(bytes("x"), control.signal),
              failure,
            ),
          cancel,
        ),
      );
      fake.b.destroy();
    },
  );
check("cancelling the answering side closes it", async () => {
  const control = new AbortController();
  const session = pair(undefined, {}, control.signal);
  const caller = await rawCaller(session.a);
  await caller.enter();
  control.abort();
  await refused(session);
});
for (const step of ["claim", "request"])
  check(
    `a caller leaving halfway through a ${step} closes the answering side`,
    async () => {
      const session = pair();
      const caller = await rawCaller(session.a);
      if (step === "request") await caller.enter();
      caller.socket.end(frame(caller.claim()).subarray(0, 6));
      await refused(session);
    },
  );
check(
  "a caller leaving during the handler closes the answering side",
  async () => {
    const session = pair(never);
    const caller = await rawCaller(session.a);
    await caller.enter();
    caller.socket.write(frame(bytes("x")));
    while (!session.calls.length) await tick();
    caller.socket.end();
    await refused(session, ["laptop:worker:1"]);
  },
);
check(
  "an answering side leaving halfway through a reply ends the exchange",
  async () => {
    const fake = rawAnswer((socket) =>
      socket.end(frame(bytes("reply")).subarray(0, 6)),
    );
    const work = verified(fake.a, (channel) =>
      channel.exchange(bytes("x"), signal),
    );
    await assert.rejects(work, failure);
    assert(fake.a.destroyed);
    fake.b.destroy();
  },
);

function gated(duplex: Duplex) {
  const waiting: (() => void)[] = [];
  let held = false;
  let stalled = false;
  let broken: Error | undefined;
  const gate = new Duplex({
    read: () => duplex.resume(),
    write(chunk, _encoding, done) {
      if (!stalled) duplex.write(chunk);
      if (held) waiting.push(done);
      else done(broken);
    },
    final(done) {
      if (!stalled) duplex.end();
      if (held) waiting.push(done);
      else done();
    },
    destroy(reason, done) {
      duplex.destroy();
      done(reason);
    },
  });
  duplex.on("data", (chunk) => gate.push(chunk) || duplex.pause());
  duplex.on("end", () => gate.push(null)).on("close", () => gate.destroy());
  function hold() {
    held = true;
  }
  function stall() {
    held = true;
    stalled = true;
  }
  function fail() {
    stalled = true;
    broken = new Error("broken");
  }
  function open() {
    held = false;
    for (const done of waiting.splice(0)) done();
  }
  return { fail, gate, hold, open, stall };
}
async function overTcp(limits: MeshLimits = {}, handle?: MeshAnswer["handle"]) {
  const accepted = Promise.withResolvers<Socket>();
  const server = listen(accepted.resolve);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const a = dial(address.port, "127.0.0.1");
  a.on("error", () => undefined);
  const b = await accepted.promise;
  server.close();
  return { a, b, ...answering(b, handle, limits) };
}
for (const kind of ["reset", "corrupted record", "vanished stream"])
  check(`a ${kind} between requests is not a normal end`, async () => {
    const corrupted = kind === "corrupted record";
    const session = corrupted ? pair() : await overTcp();
    const caller = await rawCaller(session.a);
    await caller.enter();
    await delay(20);
    if (kind === "vanished stream") session.b.destroy();
    else if (session.a instanceof Socket) session.a.resetAndDestroy();
    else session.a.write(Buffer.from([23, 3, 3, 0, 20, ...randomBytes(20)]));
    await refused(session);
  });
check("a reset between requests closes the calling side", async () => {
  const [a, b] = linkedPair();
  const fake = rawAnswer();
  fake.b.destroy();
  const reset = answering(b);
  let ended: PromiseSettledResult<void> | undefined;
  await verified(a, async (channel) => {
    await channel.exchange(bytes("x"), signal);
    a.destroy(new Error("reset"));
    await delay(20);
    [ended] = await Promise.allSettled([channel.close()]);
  });
  assert.equal(ended?.status, "rejected");
  await reset.done.catch(() => undefined);
});
async function heldReply(limits: MeshLimits = {}) {
  const [a, b] = linkedPair();
  const held = gated(b);
  const session = {
    a,
    b: held.gate,
    ...answering(
      held.gate,
      (request) => {
        if (session.calls.length === 1) held.hold();
        return request;
      },
      limits,
    ),
  };
  const caller = await rawCaller(a);
  await caller.enter();
  await delay(20);
  caller.socket.write(frame(bytes("x")));
  await caller.until(106);
  return { session, caller, held };
}
check("an unwritten reply is bound by the exchange limit", async () => {
  const { session } = await heldReply({ exchangeMs: 100, idleMs: 60_000 });
  await refused(session, ["laptop:worker:1"]);
});
check("a request sent before the reply is marked written works", async () => {
  const { session, caller, held } = await heldReply({
    exchangeMs: 400,
    idleMs: 60_000,
  });
  caller.socket.write(frame(bytes("yz")));
  await delay(20);
  assert.equal(session.calls.length, 1);
  held.open();
  await caller.until(112);
  assert.deepEqual(caller.total().subarray(106), frame(bytes("yz")));
  await delay(500);
  caller.socket.end();
  await session.done;
});
check(
  "a request begun before the reply is written gets its own limit",
  async () => {
    const { session, caller, held } = await heldReply({ exchangeMs: 600 });
    const next = frame(bytes("yz"));
    caller.socket.write(next.subarray(0, 5));
    await delay(400);
    held.open();
    await delay(400);
    caller.socket.write(next.subarray(5));
    await caller.until(112);
    caller.socket.end();
    await session.done;
  },
);
check("a request begun before the reply is written is limited", async () => {
  const { session, caller, held } = await heldReply({
    exchangeMs: 200,
    idleMs: 60_000,
  });
  caller.socket.write(frame(bytes("yz")).subarray(0, 5));
  await delay(20);
  held.open();
  await refused(session, ["laptop:worker:1"]);
});
check("a caller leaving with its reply ends normally", async () => {
  const { session, caller, held } = await heldReply();
  caller.socket.end();
  await delay(20);
  held.open();
  await session.done;
  assert(session.b.destroyed);
});
check("a caller leaving before the reply is written fails", async () => {
  const { session, caller } = await heldReply({ exchangeMs: 200 });
  caller.socket.end();
  await refused(session, ["laptop:worker:1"]);
});
check("a caller leaving without reading a long reply fails", async () => {
  const session = await overTcp({}, () => Buffer.alloc(1024 * 1024));
  const caller = await rawCaller(session.a);
  await caller.enter();
  caller.socket.pause();
  session.a.pause();
  caller.socket.write(frame(bytes("x")));
  while (!session.calls.length) await tick();
  session.a.resetAndDestroy();
  await refused(session, ["laptop:worker:1"]);
});
for (const kind of ["cancelled", "destroyed", "failed"])
  check(`a session ${kind} while its proof is sent never opens`, async () => {
    const control = new AbortController();
    const session = pair(undefined, {}, control.signal);
    const write = Object.getOwnPropertyDescriptor(Duplex.prototype, "write");
    assert(write);
    const send = write.value as Duplex["write"];
    Duplex.prototype.write = function (this: Duplex, ...args: unknown[]) {
      const [chunk] = args;
      const sent = Reflect.apply(send, this, args) as boolean;
      if (Buffer.isBuffer(chunk) && chunk.length === 97) {
        if (kind === "cancelled") control.abort();
        else if (kind === "destroyed") session.b.destroy();
        else this.destroy();
      }
      return sent;
    } as typeof send;
    const { setTimeout: start } = globalThis;
    const limits: number[] = [];
    globalThis.setTimeout = ((run: () => void, ms: number) => {
      limits.push(ms);
      return start(run, ms);
    }) as typeof setTimeout;
    try {
      const socket = connect({ socket: session.a, rejectUnauthorized: false });
      socket.on("error", () => undefined);
      await once(socket, "secureConnect");
      socket.write(Buffer.concat([Buffer.from([1]), randomBytes(32)]));
      await refused(session);
      assert(!limits.includes(30_000));
      assert.equal(getEventListeners(control.signal, "abort").length, 0);
    } finally {
      globalThis.setTimeout = start;
      Object.defineProperty(Duplex.prototype, "write", write);
    }
  });
check("cancelling a proof that has just arrived rejects it", async () => {
  const fake = rawAnswer();
  const channel = await createMeshExchange(fake.a, signal, 1000);
  const control = new AbortController();
  const { setImmediate: later } = globalThis;
  globalThis.setImmediate = ((run: () => void) => {
    queueMicrotask(() => control.abort());
    return later(run);
  }) as typeof setImmediate;
  try {
    const proof = Promise.resolve(
      channel.prove(randomBytes(32), control.signal),
    );
    await assert.rejects(proof, failure);
  } finally {
    globalThis.setImmediate = later;
  }
  assert(fake.a.destroyed);
  fake.b.destroy();
});
async function closable(timeoutMs: number) {
  const session = pair();
  const held = gated(session.a);
  const channel = await createMeshExchange(held.gate, signal, timeoutMs);
  await channel.prove(randomBytes(32), signal);
  await channel.authenticate(self, target, signal);
  return { session, held, channel };
}
check("closing an idle link whose last write fails rejects", async () => {
  const { session, held, channel } = await closable(1000);
  held.fail();
  await assert.rejects(Promise.resolve(channel.close()), failure);
  assert(held.gate.destroyed);
  await session.done.catch(() => undefined);
});
check("a reply read after the loop was blocked is refused", async () => {
  const late = frame(Buffer.alloc(4321));
  const fake = rawAnswer((socket) => {
    setTimeout(() => socket.write(late), 20);
  });
  const block = (size: number) => {
    const end = performance.now() + (size === 4321 ? 250 : 0);
    while (performance.now() < end) continue;
  };
  const use = (channel: MeshExchangeChannel) =>
    reservations(
      () => assert.rejects(channel.exchange(bytes("x"), signal), failure),
      block,
    );
  await verified(fake.a, use, { exchangeMs: 150 });
  fake.b.destroy();
});
check("closing an idle link with a stalled write side is bounded", async () => {
  const { session, held, channel } = await closable(100);
  held.stall();
  const started = performance.now();
  await assert.rejects(Promise.resolve(channel.close()), failure);
  assert(performance.now() - started < 1500);
  assert(held.gate.destroyed);
  await session.done.catch(() => undefined);
});

let current = "";
function failed(reason: unknown) {
  process.exitCode = 1;
  console.log(`✖ ${current}`);
  console.log(reason);
}
process.on("unhandledRejection", failed);
for (const { name, run } of checks) {
  current = name;
  const finished = new AbortController();
  const late = delay(5000, undefined, { signal: finished.signal }).then(() => {
    throw new Error("Timed out");
  });
  try {
    await Promise.race([Promise.resolve().then(run), late]);
    console.log(`✔ ${name}`);
  } catch (reason) {
    failed(reason);
  } finally {
    finished.abort();
  }
}
