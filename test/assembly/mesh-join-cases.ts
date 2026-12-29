import { createServer as createTlsServer } from "node:tls";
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
const options = { signal, lookup: (_peer: JoinPeer) => false };
async function setup(lookup = options.lookup) {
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
  const invite = openInvite(config);
  handler = invite.answer;
  const codes: string[] = [];
  const sockets: Socket[] = [];
  const dial = async () => {
    const raw = connect(port, host);
    sockets.push(raw);
    await once(raw, "connect");
    return raw;
  };
  const client = {
    ...options,
    ...j,
    clock,
    line: invite.line,
    connect: dial,
    showCode: (value: string) => {
      codes.push(value);
      invite.confirm(value);
    },
  };
  const parsed = readJoinLine(invite.line);
  async function wire() {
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
        link.arm(false);
        ready.resolve({ link, n: bytes.subarray(64) });
        return link.done;
      },
    ).ready;
    await base.prove(randomBytes(32), signal);
    const { link, n } = await ready.promise;
    const b = base.binding;
    const t = joinTranscript(b, i.own, n, j.own);
    const claim = {
      body: j.own,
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
await check("good join", async ({ invite, client, codes }) => {
  assert.deepEqual(await join(client), i.own);
  assert.deepEqual(await invite.result, j.own);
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
        return false;
      },
      line: "forge-join/1." + encode(raw).toString("base64url"),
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
    assert.deepEqual(await invite.result, other.own);
    await assert.rejects(join(client), { message: "used" });
  },
);
for (const reason of ["wrong-code", "expired"]) {
  await check(reason, async ({ client, advance, invite }) => {
    const attempt = join({
      ...client,
      showCode: (value) => {
        if (reason === "expired") advance(300000);
        invite.confirm(reason === "expired" ? value : "00000000");
        invite.confirm(value);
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
      assert.deepEqual(await attempt, i.own);
      assert.equal(codes.length, 1);
    },
  );
}
await check(
  "only the first claimant can recover done",
  async ({ wire, invite }) => {
    const a = await wire();
    assert.deepEqual(await a.send(encode(a.claim)), { status: "pending" });
    a.raw.destroy();
    const code = Array.from(
      digest(a.t).subarray(0, 8),
      (x) => "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"[x & 31],
    ).join("");
    invite.confirm(code);
    assert.deepEqual(
      await (await wire()).retry(a.t, other.identity.privateKey),
      invalid,
    );
    assert.deepEqual(await (await wire()).retry(randomBytes(32)), invalid);
    for (let k = 0; k < 2; k++)
      assert.deepEqual(await (await wire()).retry(a.t), {
        status: "done",
        peer: i.own,
      });
  },
);
for (const field of ["nodeId", "publicKeyPem"] as const) {
  await check(
    "trusted joiner " + field,
    async ({ client }) => {
      await assert.rejects(join(client), { message: "trusted" });
    },
    (peer) => peer[field] === j.own[field],
  );
  await check("trusted inviter " + field, async ({ client, codes }) => {
    await assert.rejects(
      join({ ...client, lookup: (peer) => peer[field] === i.own[field] }),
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
  assert.deepEqual(readJoinReply(await done), { status: "done", peer: i.own });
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
