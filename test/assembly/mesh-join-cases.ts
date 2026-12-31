import { trustedPeer } from "../../src/assembly/mesh-pair.ts";
import { mock } from "node:test";
import timers from "node:timers/promises";
import { TLSSocket, createServer as createTlsServer } from "node:tls";
import { meshCertificate } from "../../src/assembly/mesh-certificate.ts";
import assert from "node:assert/strict";
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import { once } from "node:events";
import { createServer, connect, type Socket } from "node:net";
import { join, openInvite } from "../../src/assembly/mesh-join.ts";
import {
  makeJoinLine,
  readJoinLine,
  joinTranscript,
  readJoinReply,
  type JoinPeer,
} from "../../src/assembly/mesh-join-codec.ts";
import { session } from "../../src/assembly/mesh-session.ts";
import {
  acceptMeshExchange,
  createMeshExchange,
  checkedLimits,
  openLink,
} from "../../src/assembly/mesh-exchange.ts";

const host = "127.0.0.1";
const encode = (v: unknown) => Buffer.from(JSON.stringify(v));
function device(nodeId: string, role: JoinPeer["role"] = "worker") {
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
const i = device("home", "hub"),
  j = device("laptop"),
  other = device("other");
const digest = (t: Buffer) => createHash("sha256").update(t).digest();
const limits = checkedLimits({}, 2000);
const signal = AbortSignal.timeout(15000);
const options = {
  signal,
  lookup: (_peer: JoinPeer): JoinPeer | undefined => undefined,
};
async function setup(lookup = options.lookup, lan = false) {
  let now = 0;
  const clock = () => now;
  let handler: (socket: Socket) => Promise<void>;
  const server = createServer((socket) => void handler(socket));
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const { port } = address;
  const config = { ...options, ...i, clock, addresses: [host], port, lookup };
  const roles: JoinPeer["role"][] = [];
  const invite = openInvite({
    ...config,
    ...(lan && {
      network: "lan" as const,
      addresses: ["192.168.1.1"],
      own: { ...i.own, lan: { host: "192.168.1.1", port } },
    }),
    acceptedRole: "worker",
    pending(peer) {
      roles.push(peer.role);
    },
  });
  handler = lan
    ? (socket) => invite.answer(socket, "192.168.1.2")
    : invite.answer;
  const codes: string[] = [];
  const sockets: Socket[] = [];
  const closeLinks = new Set<() => void>();
  const dial = async () => {
    const raw = connect(port, host);
    sockets.push(raw);
    await once(raw, "connect");
    return raw;
  };
  const client = {
    ...options,
    ...j,
    ...(lan && { own: { ...j.own, lan: { host: "192.168.1.2", port: 4820 } } }),
    clock,
    line: invite.line,
    connect: dial,
    showCode: (value: string) => {
      codes.push(value);
      invite.confirm(value);
    },
  };
  const parsed = readJoinLine(invite.line);
  async function wire(body = j.own) {
    const raw = await dial();
    const ready = Promise.withResolvers<{
      link: ReturnType<typeof openLink>;
      n: Buffer;
    }>();
    const base = await session(
      raw,
      signal,
      2000,
      undefined,
      (socket, bytes) => {
        const link = openLink(socket, raw, signal, limits);
        closeLinks.add(link.fail);
        link.arm(false);
        ready.resolve({ link, n: bytes.subarray(64) });
        return link.done;
      },
    ).ready;
    await base.prove(randomBytes(32), signal);
    const { link, n } = await ready.promise;
    const b = base.binding;
    const t = joinTranscript(b, parsed.inviter, n, body, parsed.network);
    const claim = {
      body,
      signature: sign(
        null,
        Buffer.concat([Buffer.from("forge-join-claim/1\0"), t]),
        j.identity.privateKey,
      ).toString("base64url"),
      mac: parsed.authenticate(t),
    };
    const send = async (data: Buffer) => {
      const [, bytes] = await Promise.all([
        link.send(data, 8192),
        link.read(8192),
      ]);
      return readJoinReply(bytes);
    };
    function retry(first: Buffer, key = j.identity.privateKey) {
      const h = digest(first);
      return send(
        Buffer.concat([
          h,
          sign(
            null,
            encode([
              "forge-join-retry/1",
              b,
              n.toString("base64url"),
              h.toString("base64url"),
            ]),
            key,
          ),
        ]),
      );
    }
    return { claim, t, send, retry, raw, link, b, n };
  }
  return {
    invite,
    roles,
    client,
    codes,
    wire,
    sockets,
    advance: (ms: number) => {
      now += ms;
    },
    replace: (fn: typeof handler) => {
      handler = fn;
    },
    close: () => {
      invite.close();
      for (const close of closeLinks) close();
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;
async function check(
  name: string,
  run: (s: Setup) => Promise<void>,
  lookup = options.lookup,
) {
  const s = await setup(lookup);
  try {
    await run(s);
    console.log(name);
  } finally {
    s.close();
  }
}
const invalid = { status: "refused", reason: "invalid" };
await check("claim takes inviter name", async ({ wire, invite }) => {
  const a = await wire({ ...j.own, nodeId: i.own.nodeId });
  assert.deepEqual(await a.send(encode(a.claim)), {
    status: "refused",
    reason: "trusted",
  });
  await assert.rejects(invite.result, { message: "trusted" });
});
for (const nodeId of [i.own.nodeId, "alias"]) {
  await check("own invite " + nodeId, async ({ client, codes, invite }) => {
    const own = { ...i.own, nodeId };
    const lookup = mock.fn(() => own);
    await assert.rejects(join({ ...client, ...i, own, lookup }), {
      message: "trusted",
    });
    assert.equal(lookup.mock.callCount(), 0);
    assert.equal(codes.length, 0);
    assert.equal(invite.confirm("00000000"), "none waiting");
  });
}
let broken = false;
await check(
  "broken peer at confirmation",
  async ({ client, invite }) => {
    const shown = Promise.withResolvers<string>();
    const attempt = join({ ...client, showCode: shown.resolve });
    const value = await shown.promise;
    broken = true;
    assert.equal(invite.confirm(value), "over");
    await assert.rejects(attempt, { message: "invalid" });
    await assert.rejects(invite.result, { message: "invalid" });
  },
  () => (broken ? { ...j.own, publicKeyPem: "broken" } : undefined),
);
await check(
  "broken stored device at claim",
  async ({ wire, invite, client }) => {
    const a = await wire();
    assert.deepEqual(
      await a.send(
        encode({
          ...a.claim,
          signature: Buffer.alloc(64).toString("base64url"),
        }),
      ),
      invalid,
    );
    assert.equal(invite.confirm("00000000"), "none waiting");
    await assert.rejects(join(client), { message: "invalid" });
    assert.equal(invite.confirm("00000000"), "over");
    await assert.rejects(invite.result, { message: "invalid" });
  },
  () => ({ ...j.own, publicKeyPem: "broken" }),
);
await check("broken stored device after done", async ({ invite, client }) => {
  let broken = false;
  await assert.rejects(
    join({
      ...client,
      lookup: () => (broken ? { ...i.own, publicKeyPem: "broken" } : undefined),
      showCode: (value) => {
        broken = true;
        invite.confirm(value);
      },
    }),
    { message: "invalid" },
  );
});
await check("good join", async ({ invite, client, codes }) => {
  assert.deepEqual((await join(client)).peer, i.own);
  assert.deepEqual((await invite.result).peer, j.own);
  assert.match(codes.join(""), /^[23456789A-HJ-NP-Z]{8}$/);
});
await check("wrong secret stays private", async ({ client, codes }) => {
  const line = makeJoinLine(readJoinLine(client.line));
  await assert.rejects(join({ ...client, line }), { message: "invalid" });
  assert.equal(codes.length, 0);
  await join(client);
});
await check("expiry", async ({ advance, client }) => {
  advance(300000);
  await assert.rejects(join(client), { message: "expired" });
});
await check("swapped inviter", async ({ client, codes }) => {
  const raw = JSON.parse(
    Buffer.from(client.line.split(".")[1]!, "base64url").toString(),
  ) as { inviter: JoinPeer };
  let verified = false;
  raw.inviter = { ...i.own, publicKeyPem: other.own.publicKeyPem };
  await assert.rejects(
    join({
      ...client,
      lookup: () => {
        verified = true;
        return undefined;
      },
      line: "forge-join/2." + encode(raw).toString("base64url"),
    }),
    { message: "invalid" },
  );
  assert.equal(codes.length, 0);
  assert.equal(verified, false);
  await join(client);
});
await check("secret in transport failure", async ({ client }) => {
  const { secret } = JSON.parse(
    Buffer.from(client.line.split(".")[1]!, "base64url").toString(),
  ) as { secret: string };
  await assert.rejects(
    join({ ...client, connect: () => Promise.reject(new Error(secret)) }),
    (error) =>
      error instanceof Error &&
      error.message === "invalid" &&
      !error.stack?.includes(secret),
  );
});
await check("claim replay and altered body", async ({ wire, client }) => {
  const a = await wire();
  const b = await wire();
  assert.deepEqual(await b.send(encode(a.claim)), invalid);
  assert.deepEqual(
    await a.send(encode({ ...a.claim, body: { ...j.own, nodeId: "changed" } })),
    invalid,
  );
  await join(client);
});
await check("replay with refreshed MAC", async ({ wire }) => {
  const a = await wire(),
    b = await wire();
  assert.deepEqual(
    await b.send(encode({ ...a.claim, mac: b.claim.mac })),
    invalid,
  );
});
await check("changed body with refreshed signature", async ({ wire }) => {
  const a = await wire();
  const body = { ...j.own, nodeId: "different" };
  const t = joinTranscript(a.b, i.own, a.n, body);
  const signature = sign(
    null,
    Buffer.concat([Buffer.from("forge-join-claim/1\0"), t]),
    j.identity.privateKey,
  ).toString("base64url");
  assert.deepEqual(
    await a.send(encode({ ...a.claim, body, signature })),
    invalid,
  );
});
await check("signature with correct MAC", async ({ wire, client }) => {
  const a = await wire();
  assert.deepEqual(
    await a.send(
      encode({ ...a.claim, signature: Buffer.alloc(64).toString("base64url") }),
    ),
    invalid,
  );
  await join(client);
});
await check(
  "one use even when a thief presents the line first",
  async ({ client, invite, codes }) => {
    const shown = Promise.withResolvers<string>();
    const thief = join({ ...client, ...other, showCode: shown.resolve });
    const value = await shown.promise;
    await assert.rejects(join(client), { message: "used" });
    assert.equal(codes.length, 0);
    invite.confirm(value);
    await thief;
    assert.deepEqual((await invite.result).peer, other.own);
    await assert.rejects(join(client), { message: "used" });
  },
);
for (const reason of ["wrong-code", "expired"]) {
  await check(reason, async ({ client, advance, invite }) => {
    const attempt = join({
      ...client,
      showCode: (value) => {
        if (reason === "expired") advance(300000);
        assert.equal(
          invite.confirm(reason === "expired" ? value : "00000000"),
          reason === "expired" ? "over" : "wrong code",
        );
        assert.equal(invite.confirm(value), "over");
      },
    });
    await assert.rejects(attempt, { message: reason });
    await assert.rejects(invite.result, { message: reason });
  });
}
for (const confirmed of [false, true]) {
  await check(
    confirmed ? "lost done" : "pending reconnect",
    async ({ client, invite, sockets, codes }) => {
      const next = Promise.withResolvers<void>();
      const attempt = join({
        ...client,
        connect: async () => {
          const socket = await client.connect();
          if (sockets.length === 2) next.resolve();
          return socket;
        },
        showCode: (value) => {
          codes.push(value);
          sockets[0]!.destroy();
          if (confirmed) invite.confirm(value);
        },
      });
      await next.promise;
      if (!confirmed) invite.confirm(codes[0]!);
      assert.deepEqual((await attempt).peer, i.own);
      assert.equal(codes.length, 1);
    },
  );
}
await check(
  "only the first claimant can recover done",
  async ({ wire, invite, advance }) => {
    const a = await wire();
    assert.deepEqual(await a.send(encode(a.claim)), { status: "pending" });
    a.raw.destroy();
    const code = Array.from(
      digest(a.t).subarray(0, 8),
      (x) => "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"[x & 31],
    ).join("");
    assert.equal(invite.confirm(code), "done");
    assert.deepEqual(
      await (await wire()).retry(a.t, other.identity.privateKey),
      invalid,
    );
    assert.deepEqual(await (await wire()).retry(randomBytes(32)), invalid);
    for (let k = 0; k < 2; k++)
      assert.deepEqual(await (await wire()).retry(a.t), {
        status: "done",
        peer: i.own,
        grant: (await invite.result).grant,
      });
    advance(300000);
    assert.deepEqual(await (await wire()).retry(a.t), {
      status: "refused",
      reason: "expired",
    });
  },
);
for (const field of ["nodeId", "publicKeyPem"] as const) {
  await check(
    "trusted joiner " + field,
    async ({ client }) => {
      await assert.rejects(join(client), { message: "trusted" });
    },
    (peer) => ({ ...other.own, [field]: peer[field] }),
  );
  await check("trusted inviter " + field, async ({ client, codes }) => {
    await assert.rejects(
      join({
        ...client,
        lookup: (peer) => ({ ...other.own, [field]: peer[field] }),
      }),
      { message: "trusted" },
    );
    assert.equal(codes.length, 0);
    await join(client);
  });
}
await check("pending on second socket", async ({ wire, invite, advance }) => {
  advance(299999);
  const a = await wire();
  assert.deepEqual(await a.send(encode(a.claim)), { status: "pending" });
  a.raw.destroy();
  advance(299999);
  const b = await wire();
  assert.deepEqual(await b.retry(a.t), { status: "pending" });
  const done = b.link.read(8192);
  invite.confirm(
    Array.from(
      digest(a.t).subarray(0, 8),
      (x) => "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"[x & 31],
    ).join(""),
  );
  assert.deepEqual(readJoinReply(await done), {
    status: "done",
    peer: i.own,
    grant: (await invite.result).grant,
  });
});
await check("ordinary request", async ({ wire, client }) => {
  assert.deepEqual(
    await (await wire()).send(encode({ request: "mesh" })),
    invalid,
  );
  await join(client);
});
await check("unknown caller", async ({ replace, client }) => {
  let handled = false;
  replace((raw) =>
    acceptMeshExchange(
      raw,
      {
        ...i.identity,
        lookup: () => undefined,
        handle: () => {
          handled = true;
          return Buffer.alloc(0);
        },
      },
      signal,
      2000,
    ).catch(() => undefined),
  );
  const channel = await createMeshExchange(
    await client.connect(),
    signal,
    2000,
  );
  await channel.prove(randomBytes(32), signal);
  await assert.rejects(
    channel.authenticate(
      { ...j.identity, nodeId: j.own.nodeId },
      { role: i.own.role, publicKey: createPublicKey(i.identity.privateKey) },
      signal,
    ),
  );
  assert.equal(handled, false);
});
await check(
  "two TLS channels cannot relay the inviter proof",
  async ({ client }) => {
    let disclosed = false;
    const proxy = createServer();
    proxy.listen(0, host);
    await once(proxy, "listening");
    const address = proxy.address();
    assert(address && typeof address !== "string");
    const relay = Promise.withResolvers<void>();
    proxy.once("connection", (raw) => {
      const tls = createTlsServer(
        { ...meshCertificate(), minVersion: "TLSv1.3", maxVersion: "TLSv1.3" },
        (socket) => {
          socket.once("data", (frame: Buffer) => {
            void (async () => {
              const upstream = await client.connect();
              const base = await session(
                upstream,
                signal,
                2000,
                undefined,
                (secure, bytes) => {
                  socket.write(Buffer.concat([Buffer.from([2]), bytes]));
                  socket.on("data", () => {
                    disclosed = true;
                    socket.destroy();
                  });
                  return new Promise<void>((resolve) =>
                    socket.on("close", () => {
                      secure.destroy();
                      upstream.destroy();
                      resolve();
                      relay.resolve();
                    }),
                  );
                },
              ).ready;
              await base.prove(frame.subarray(1), signal);
            })().catch(relay.reject);
          });
        },
      );
      tls.emit("connection", raw);
    });
    try {
      await assert.rejects(
        join({
          ...client,
          connect: async () => {
            const raw = connect(address.port, host);
            await once(raw, "connect");
            return raw;
          },
        }),
        { message: "invalid" },
      );
      await relay.promise;
      assert.equal(disclosed, false);
    } finally {
      proxy.close();
    }
  },
);

function intercept(transform: (frame: Buffer, args: unknown[]) => void) {
  const write = Reflect.get(TLSSocket.prototype, "write");
  return mock.method(
    TLSSocket.prototype,
    "write",
    function (this: TLSSocket, ...args: unknown[]) {
      const frame = args[0];
      if (Buffer.isBuffer(frame)) transform(frame, args);
      return Reflect.apply(write, this, args) as boolean;
    },
  );
}
for (const change of [
  { nodeId: "changed" },
  { role: "worker" },
  { publicKeyPem: other.own.publicKeyPem },
  { role: "invalid" },
]) {
  await check(
    "done binds " + Object.keys(change).join(),
    async ({ client, codes, sockets, advance }) => {
      const hook = intercept((frame, args) => {
        if (!frame.subarray(4).toString().startsWith('{"status":"done"'))
          return;
        const bytes = encode({
          ...readJoinReply(frame.subarray(4)),
          peer: { ...i.own, ...change },
        });
        const head = Buffer.alloc(4);
        head.writeUInt32BE(bytes.length);
        args[0] = Buffer.concat([head, bytes]);
      });
      try {
        await assert.rejects(
          join({
            ...client,
            connect: async () => {
              if (sockets.length) advance(300000);
              return client.connect();
            },
          }),
          { message: "invalid" },
        );
        assert.equal(sockets.length, 1);
        assert.equal(codes.length, 1);
      } finally {
        hook.mock.restore();
      }
    },
  );
}
const failures: unknown[] = [];
await check("confirm during pending send", async ({ client, invite }) => {
  const watch = (reason: unknown) => failures.push(reason);
  process.on("unhandledRejection", watch);
  let sent: (() => void) | undefined;
  const hook = intercept((frame, args) => {
    if (frame.subarray(4).equals(encode({ status: "pending" }))) {
      sent = args[1] as () => void;
      args[1] = () => undefined;
    }
  });
  try {
    assert.deepEqual(
      (
        await join({
          ...client,
          showCode(value) {
            invite.confirm(value);
            assert(sent);
            sent();
          },
        })
      ).peer,
      i.own,
    );
    await timers.setImmediate();
    await timers.setImmediate();
    assert.deepEqual(failures, []);
  } finally {
    hook.mock.restore();
    process.off("unhandledRejection", watch);
  }
});
await check(
  "recover after failed connects and handshake",
  async ({ client, invite, codes, sockets, replace }) => {
    let calls = 0;
    const peer = await join({
      ...client,
      connect: async () => {
        calls++;
        if (calls === 2 || calls === 3) throw new Error("private");
        if (calls === 4)
          replace((raw) => {
            raw.destroy();
            return Promise.resolve();
          });
        if (calls === 5) {
          replace(invite.answer);
          invite.confirm(codes[0]!);
        }
        return client.connect();
      },
      showCode(value) {
        codes.push(value);
        sockets[0]!.destroy();
      },
    });
    assert.deepEqual(peer.peer, i.own);
    assert.equal(calls, 5);
    assert.equal(codes.length, 1);
  },
);
for (const reason of ["expired", "invalid"]) {
  await check("retry wait " + reason, async ({ client, advance, sockets }) => {
    const stop = new AbortController();
    let waits = 0;
    const delay = timers.setTimeout;
    const hook = mock.method(
      timers,
      "setTimeout",
      (ms: number, _: unknown, opts: { signal: AbortSignal }) => {
        waits++;
        assert(ms > 0 && ms <= 1000);
        assert.equal(opts.signal, stop.signal);
        if (reason === "expired") {
          advance(300000);
          return Promise.resolve();
        }
        const waiting = delay(0, undefined, opts);
        stop.abort();
        return waiting;
      },
    );
    try {
      await assert.rejects(
        join({
          ...client,
          signal: stop.signal,
          connect: async () => {
            if (sockets.length) throw new Error("unexpected dial");
            return client.connect();
          },
          showCode() {
            sockets[0]!.destroy();
          },
        }),
        { message: reason },
      );
      assert.equal(waits, 1);
    } finally {
      hook.mock.restore();
    }
  });
}
await check(
  "wrong inviter on reconnect",
  async ({ client, sockets, replace, advance }) => {
    let attempts = 0;
    await assert.rejects(
      join({
        ...client,
        connect: async () => {
          if (++attempts > 2) advance(300000);
          return client.connect();
        },
        showCode() {
          replace((raw) =>
            acceptMeshExchange(
              raw,
              {
                ...other.identity,
                lookup: () => undefined,
                handle: () => Buffer.alloc(0),
              },
              signal,
              2000,
            ).catch(() => undefined),
          );
          sockets[0]!.destroy();
        },
      }),
      { message: "invalid" },
    );
    assert.equal(attempts, 2);
  },
);

for (const change of [
  "downgrade",
  "remove",
  "nodeId",
  "publicKeyPem",
] as const) {
  let stored: JoinPeer | undefined = { ...j.own, role: "hub" };
  await check(
    "peer changes before confirmation: " + change,
    async ({ invite, client }) => {
      const joining = join({
        ...client,
        showCode(value) {
          stored =
            change === "remove"
              ? undefined
              : change === "downgrade"
                ? { ...j.own, lan: { host, port: 4321 } }
                : { ...other.own, [change]: j.own[change] };
          invite.confirm(value);
        },
      });
      if (change === "nodeId" || change === "publicKeyPem") {
        await assert.rejects(joining, { message: "trusted" });
        await assert.rejects(invite.result, { message: "trusted" });
        return;
      }
      assert.equal((await joining).grant.role, "worker");
      const result = await invite.result;
      assert.equal(result.repair, change === "downgrade");
      assert.deepEqual(result.peer, stored ?? j.own);
    },
    () => stored,
  );
}
for (const [inviter, joiner] of [
  [true, false],
  [false, true],
  [true, true],
] as const) {
  const stored = { ...j.own };
  await check(
    `repair inviter=${inviter} joiner=${joiner}`,
    async ({ invite, client, codes, roles }) => {
      assert.equal(invite.confirm("00000000"), "none waiting");
      const result = await join({
        ...client,
        lookup: (peer) =>
          trustedPeer(j.own, joiner ? [i.own] : [], peer, joiner),
      });
      assert.equal(result.repair, joiner);
      assert.deepEqual(roles, [result.grant.role]);
      assert.equal((await invite.result).repair, inviter);
      assert.deepEqual((await invite.result).peer, inviter ? stored : j.own);
      assert.deepEqual(result.grant, (await invite.result).grant);
      assert.equal(codes.length, 1);
    },
    (peer) => trustedPeer(i.own, inviter ? [stored] : [], peer, inviter),
  );
}
for (const peer of [
  { ...j.own, publicKeyPem: other.own.publicKeyPem },
  { ...j.own, nodeId: other.own.nodeId },
  { ...other.own, publicKeyPem: i.own.publicKeyPem },
  { ...other.own, nodeId: i.own.nodeId },
])
  assert.throws(() => trustedPeer(i.own, [j.own], peer), /INPUT_CONFLICT/);
assert.throws(
  () => trustedPeer(i.own, [{ ...j.own, role: "hub" }], j.own),
  /laptop is already saved as hub, not worker\. Run forge mesh untrust laptop, then pair again\./,
);
assert.throws(() => trustedPeer(i.own, [], j.own, true), /INPUT_CONFLICT/);
assert.throws(
  () => trustedPeer(i.own, [j.own, j.own], j.own),
  /INPUT_CONFLICT/,
);
await check(
  "inviter assigns worker despite hub request",
  async ({ client, invite }) => {
    const result = await join({ ...client, own: { ...j.own, role: "hub" } });
    assert.equal(result.requestedRole, "hub");
    assert.equal(result.grant.role, "worker");
    assert.deepEqual((await invite.result).peer, j.own);
    assert.deepEqual(result.grant, (await invite.result).grant);
  },
);
await check("sixteen callers and overflow", async ({ wire }) => {
  const active = await Promise.all(Array.from({ length: 16 }, () => wire()));
  await assert.rejects(wire());
  for (const a of active) assert.deepEqual(await a.send(encode({})), invalid);
});
await check("silent caller expires at five seconds", async ({ wire }) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const a = await wire();
    const closed = once(a.raw, "close");
    mock.timers.tick(4999);
    assert(!a.raw.destroyed);
    mock.timers.tick(1);
    await closed;
  } finally {
    mock.timers.reset();
  }
});
await check("frame limit includes exactly 8192 bytes", async ({ wire }) => {
  assert.deepEqual(await (await wire()).send(Buffer.alloc(8192)), invalid);
  const a = await wire();
  await assert.rejects(
    Promise.all([a.link.send(Buffer.alloc(8193), 8193), a.link.read(8192)]),
  );
});
for (const field of [
  "publicKeyPem",
  "transcript",
  "role",
  "signature",
  "early",
]) {
  await check("reject grant " + field, async ({ client, codes }) => {
    const hook = intercept((frame, args) => {
      const data = frame.subarray(4);
      const early = field === "early";
      if (
        !data
          .toString()
          .startsWith(early ? '{"status":"pending"' : '{"status":"done"')
      )
        return;
      const reply = readJoinReply(data);
      const grant =
        reply.status === "done"
          ? { ...reply.grant }
          : {
              transcript: randomBytes(32).toString("base64url"),
              ...j.own,
              time: 0,
              signature: Buffer.alloc(64).toString("base64url"),
            };
      if (field === "publicKeyPem") grant.publicKeyPem = other.own.publicKeyPem;
      if (field === "transcript")
        grant.transcript = randomBytes(32).toString("base64url");
      if (field === "signature")
        grant.signature = Buffer.alloc(64).toString("base64url");
      if (field === "role") grant.role = "hub";
      if (field === "publicKeyPem" || field === "transcript")
        grant.signature = sign(
          null,
          encode([
            "forge-join-grant/1",
            grant.transcript,
            grant.publicKeyPem,
            grant.nodeId,
            grant.role,
            grant.time,
          ]),
          i.identity.privateKey,
        ).toString("base64url");
      const bytes = encode({ status: "done", peer: i.own, grant });
      const head = Buffer.alloc(4);
      head.writeUInt32BE(bytes.length);
      args[0] = Buffer.concat([head, bytes]);
    });
    try {
      await assert.rejects(join(client), { message: "invalid" });
      assert.equal(codes.length, field === "early" ? 0 : 1);
    } finally {
      hook.mock.restore();
    }
  });
}
for (const stage of ["connect", "proof", "retry", "success"]) {
  await check(
    "slow pairing " + stage,
    async ({ client, advance, invite, replace }) => {
      let remote: Socket;
      replace((raw) => {
        remote = raw;
        return invite.answer(raw);
      });
      let elapsed = 0;
      let expired = -1;
      let attempts = 0;

      const jobs = new Map<number, { at: number; run: () => void }>();
      let id = 0;
      const schedule = mock.method(
        globalThis,
        "setTimeout",
        (run: () => void, ms: number) => {
          jobs.set(++id, { at: client.clock() + ms, run });
          return id;
        },
      );
      const cancelTimer = clearTimeout;
      const clear = mock.method(
        globalThis,
        "clearTimeout",
        (key: number | NodeJS.Timeout) => {
          if (typeof key === "number") jobs.delete(key);
          else cancelTimer(key);
        },
      );
      const tick = (ms: number) => {
        elapsed += ms;
        advance(ms);
        for (const [key, job] of jobs) {
          if (job.at > client.clock()) continue;
          jobs.delete(key);
          job.run();
        }
      };
      const expire = (remaining: number) => {
        tick(remaining - 1);
        tick(1);
      };
      const pause = mock.method(timers, "setTimeout", () => Promise.resolve());
      const hook = intercept((frame) => {
        if (frame.length === 97 && frame[0] === 2) tick(4000);
        if (!frame.subarray(4).toString().startsWith('{"status":"pending"'))
          return;
        if (stage === "success") tick(9000);
        if (stage === "proof") expire(10000);
        if (attempts === 2) expire(4000);
      });
      try {
        if (stage === "connect")
          replace(async (raw) => {
            await once(raw, "data");
            expire(5000);
          });
        const attempt = join({
          ...client,
          connect: async (_, _port, cancel) => {
            attempts++;
            elapsed = 0;
            cancel.addEventListener("abort", () => {
              expired = elapsed;
            });
            tick(attempts === 1 ? 8000 : 2000);
            return client.connect();
          },
          showCode(value) {
            if (stage === "retry") remote.destroy();
            else client.showCode(value);
          },
        });
        if (stage === "success") {
          assert.deepEqual((await attempt).peer, i.own);
          assert.equal(elapsed, 21000);
        } else {
          await assert.rejects(attempt, { message: "invalid" });
          assert.equal(
            expired,
            stage === "connect" ? 13000 : stage === "proof" ? 22000 : 10000,
          );
          assert.equal(attempts, stage === "retry" ? 2 : 1);
        }
      } finally {
        hook.mock.restore();
        pause.mock.restore();
        schedule.mock.restore();
        clear.mock.restore();
      }
    },
  );
}

for (const mode of ["ok", "expired", "wrong", "used"]) {
  const s = await setup(options.lookup, true);
  try {
    assert(s.invite.line.startsWith("forge-join/3."));
    const data = JSON.parse(
      Buffer.from(s.invite.line.split(".")[1]!, "base64url").toString(),
    ) as { inviter: { lan: { port: number } }; port: number };
    data.inviter.lan.port = data.port = data.port === 4820 ? 4821 : 4820;
    const line = "forge-join/3." + encode(data).toString("base64url");
    await assert.rejects(join({ ...s.client, line }));
    assert.equal(s.roles.length, 0);
    s.advance(299999);
    const ready = Promise.withResolvers<string>();
    const result = join({
      ...s.client,
      clock: () => 9000000,
      showCode: ready.resolve,
    });
    const value = await ready.promise;
    if (mode === "used")
      await assert.rejects(
        join({
          ...s.client,
          ...other,
          own: { ...other.own, lan: { host: "192.168.1.2", port: 4820 } },
        }),
        /used/,
      );
    if (mode === "expired") s.advance(1);
    s.invite.confirm(mode === "wrong" ? "x" : value);
    if (mode === "expired" || mode === "wrong") {
      await assert.rejects(result, /expired|wrong-code/);
      await assert.rejects(s.invite.result, /expired|wrong-code/);
    } else {
      assert.deepEqual(
        (await result).peer.lan,
        readJoinLine(s.invite.line).inviter.lan,
      );
      assert.deepEqual((await s.invite.result).peer.lan, {
        host: "192.168.1.2",
        port: 4820,
      });
    }
  } finally {
    s.close();
  }
}

{
  const s = await setup(options.lookup, true);
  try {
    const body = { ...j.own, lan: { host: "192.168.1.2", port: 4820 } };
    const a = await s.wire(body);
    const b = await s.wire(body);
    assert.deepEqual(await b.send(encode(a.claim)), invalid);
    assert.equal(s.roles.length, 0);
  } finally {
    s.close();
  }
}

for (const mismatch of ["missing", "source", "role"]) {
  const s = await setup(
    mismatch === "role" ? () => ({ ...j.own, role: "hub" }) : options.lookup,
    true,
  );
  try {
    s.replace((raw) =>
      s.invite.answer(
        raw,
        mismatch === "missing"
          ? undefined
          : mismatch === "source"
            ? "192.168.1.3"
            : "192.168.1.2",
      ),
    );
    const attempt = await s.wire(s.client.own);
    assert.deepEqual(
      await attempt.send(encode(attempt.claim)),
      mismatch !== "role" ? invalid : { status: "refused", reason: "trusted" },
    );
    assert.deepEqual(s.roles, []);
  } finally {
    s.close();
  }
}

for (const lan of [false, true]) {
  const s = await setup(options.lookup, lan);
  try {
    const line = s.invite.line.replace(
      /^forge-join\/\d/,
      lan ? "forge-join/2" : "forge-join/3",
    );
    await assert.rejects(join({ ...s.client, line }), /invalid/);
    assert.deepEqual(s.roles, []);
  } finally {
    s.close();
  }
}

for (const mode of ["retry", "expired", "role", "late", "key"]) {
  const s = await setup(
    mode === "key"
      ? () => ({ ...j.own, publicKeyPem: other.own.publicKeyPem })
      : options.lookup,
    true,
  );
  try {
    const a = await s.wire(
      mode === "role" ? { ...s.client.own, role: "hub" } : s.client.own,
    );
    const reply = await a.send(encode(a.claim));
    if (mode === "key") {
      assert.deepEqual(reply, { status: "refused", reason: "trusted" });
      continue;
    }
    assert.deepEqual(reply, { status: "pending" });
    a.raw.destroy();
    const code = Array.from(
      digest(a.t).subarray(0, 8),
      (x) => "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"[x & 31],
    ).join("");
    if (mode === "expired") s.advance(300001);
    if (mode === "role" || mode === "expired") {
      assert.equal(s.invite.confirm(code), "over");
      const reason = mode === "role" ? "trusted" : "expired";
      await assert.rejects(s.invite.result, { message: reason });
      assert.deepEqual(await (await s.wire(s.client.own)).retry(a.t), {
        status: "refused",
        reason,
      });
      continue;
    }
    assert.equal(s.invite.confirm(code), "done");
    if (mode === "late") s.advance(300001);
    assert.deepEqual(await (await s.wire(s.client.own)).retry(a.t), {
      status: "done",
      peer: readJoinLine(s.invite.line).inviter,
      grant: (await s.invite.result).grant,
    });
  } finally {
    s.close();
  }
}
