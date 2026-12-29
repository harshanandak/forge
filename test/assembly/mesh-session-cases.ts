import { checkMeshProof } from "./mesh-proof-contract.ts";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { Socket } from "node:net";
import { duplexPair as streamPair } from "node:stream";
import {
  setImmediate as tick,
  setTimeout as delay,
} from "node:timers/promises";
import { connect, createServer, TLSSocket } from "node:tls";
import { meshCertificate } from "../../src/assembly/mesh-certificate.ts";
import {
  acceptMeshSession,
  clampMs,
  createMeshSession,
} from "../../src/assembly/mesh-session.ts";
import { probeTcp, connectMeshTcp } from "../../src/assembly/mesh-tcp.ts";
import { openMesh } from "../../src/assembly/node-mesh.ts";
import { signMeshProof, type MeshChannel } from "../../src/ports/node-mesh.ts";
import { adapter, host } from "./mesh-session-fixture.ts";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const target = { role: "hub", publicKey } as const;
const { signal } = new AbortController();
const nonce = randomBytes(32);
const packet = Buffer.concat([Buffer.from([1]), nonce]);
const ms = 1000;
for (const tcp of [true, false])
  for (const role of ["hub", "worker"] as const)
    await checkMeshProof((peer, key) => adapter(peer.role, key, tcp), role);
function replace(target: object, name: string, value: unknown) {
  const own = Object.getOwnPropertyDescriptor(target, name);
  Object.defineProperty(target, name, {
    configurable: true,
    writable: true,
    value,
  });
  return () => {
    if (own) Object.defineProperty(target, name, own);
    else Reflect.deleteProperty(target, name);
  };
}
let released = 0;
function release(channel: MeshChannel) {
  assert(Object.isFrozen(channel));
  assert.deepEqual(Object.keys(channel).sort(), [
    "binding",
    "close",
    "encrypted",
    "prove",
  ]);
  return ++released;
}
for (const tcp of [true, false])
  for (const role of ["worker", "hub"] as const)
    for (let i = 0; i < 3; i++) {
      const previous = released;
      assert.equal(
        await openMesh(
          { role, publicKey },
          [adapter(role, privateKey, tcp)],
          signal,
          release,
        ),
        previous + 1,
      );
    }
released = 0;
function duplexPair() {
  const [a, b] = streamPair();
  a.once("close", () => b.push(null));
  b.once("close", () => a.push(null));
  return [a, b] as const;
}
function raw() {
  const [a, b] = duplexPair();
  return { a, b };
}
function fake(answer: (socket: TLSSocket, nonce: Buffer) => void) {
  const [a, b] = duplexPair();
  const server = createServer(meshCertificate(), (socket) => {
    socket.on("error", () => undefined);
    socket.once("data", (request: Buffer) =>
      answer(socket, request.subarray(1)),
    );
    socket.on("end", () => socket.end());
  });
  server.emit("connection", b);
  return { a, b, open: () => createMeshSession(a, signal, ms) };
}
function binding(socket: TLSSocket) {
  return {
    binding: socket
      .exportKeyingMaterial(32, "EXPORTER-Channel-Binding", Buffer.alloc(0))
      .toString("base64url"),
  };
}
function response(signature: Uint8Array) {
  return Buffer.concat([Buffer.from([2]), signature]);
}
function attempt(pair: ReturnType<typeof fake>, cancel = signal) {
  return openMesh(
    target,
    [
      {
        kind: "tailscale",
        probe: () => Promise.resolve(true),
        connect: pair.open,
      },
    ],
    cancel,
    release,
  );
}
const mismatch = /PEER_IDENTITY_MISMATCH/;
const stale = signMeshProof({ binding: "old" }, "hub", privateKey, nonce);
for (const kind of [
  "role",
  "key",
  "nonce",
  "stale",
  "short",
  "type",
  "extra",
  "duplicate",
]) {
  const pair = fake((socket, challenge) => {
    const proof = signMeshProof(
      binding(socket),
      kind === "role" ? "worker" : "hub",
      kind === "key" ? generateKeyPairSync("ed25519").privateKey : privateKey,
      kind === "nonce" ? nonce : challenge,
    );
    const bytes = response(kind === "stale" ? stale : proof);
    if (kind === "short") socket.end(bytes.subarray(0, 20));
    else if (kind === "extra")
      socket.write(Buffer.concat([bytes, Buffer.alloc(1)]));
    else if (kind === "duplicate") socket.write(Buffer.concat([bytes, bytes]));
    else {
      if (kind === "type") bytes[0] = 1;
      socket.write(bytes);
    }
  });
  await assert.rejects(attempt(pair), mismatch);
  assert.equal(released, 0);
  pair.b.destroy();
}
{
  const upstream = await adapter("hub", privateKey, false).connect(
    target,
    signal,
  );
  assert(upstream);
  const relay = fake((socket, challenge) => {
    void upstream
      .prove(challenge, signal)
      .then((proof) => socket.write(response(proof as Buffer)));
  });
  await assert.rejects(attempt(relay), mismatch);
  assert.equal(released, 0);
  await upstream.close();
  relay.b.destroy();
}
for (const abort of [true, false]) {
  const control = new AbortController();
  const pending = Promise.withResolvers<() => void>();
  const pair = fake((socket, challenge) => {
    const bytes = response(
      signMeshProof(binding(socket), "hub", privateKey, challenge),
    );
    socket.write(bytes.subarray(0, 5));
    pending.resolve(() => socket.write(bytes.subarray(5)));
  });
  const result = attempt(pair, control.signal);
  const send = await pending.promise;
  await tick();
  assert.equal(released, 0);
  if (abort) {
    control.abort();
    await assert.rejects(result);
    assert.equal(released, 0);
  } else {
    send();
    assert.equal(await result, 1);
    assert.equal(released, 1);
  }
  pair.b.destroy();
}
for (const kind of [
  "wrong",
  "extra",
  "duplicate",
  "truncated",
  "plaintext",
  "legacy",
  "fragment",
]) {
  const [a, b] = duplexPair();
  const done = acceptMeshSession(b, "hub", privateKey, signal, ms);
  const checked = kind === "fragment" ? done : assert.rejects(done);
  if (kind === "plaintext") a.write("not tls");
  else {
    const client = connect({
      socket: a,
      rejectUnauthorized: false,
      maxVersion: kind === "legacy" ? "TLSv1.2" : "TLSv1.3",
    });
    client.on("error", () => undefined);
    if (kind !== "legacy") {
      await once(client, "secureConnect");
      if (kind === "wrong") client.write(Buffer.from([2]));
      else if (kind === "truncated") client.end(packet.subarray(0, 3));
      else if (kind === "extra")
        client.write(Buffer.concat([packet, Buffer.alloc(1)]));
      else {
        const reply = once(client, "data");
        client.write(packet.subarray(0, 4));
        await tick();
        client.write(packet.subarray(4));
        const bytes: unknown = (await reply)[0];
        assert.deepEqual(
          bytes,
          response(signMeshProof(binding(client), "hub", privateKey, nonce)),
        );
        if (kind === "duplicate") client.write(packet);
        else client.end();
      }
    }
  }
  await checked;
  assert(b.destroyed);
  a.destroy();
}
for (const kind of ["export", "reuse", "certificate"]) {
  const patch =
    kind === "reuse"
      ? replace(TLSSocket.prototype, "isSessionReused", () => true)
      : kind === "certificate"
        ? replace(
            TLSSocket.prototype,
            "getPeerX509Certificate",
            () => undefined,
          )
        : replace(TLSSocket.prototype, "exportKeyingMaterial", () => {
            throw new Error("no exporter");
          });
  const pair = fake(() => undefined);
  await assert.rejects(pair.open());
  assert(pair.a.destroyed);
  patch();
  pair.b.destroy();
}
for (const abort of [true, false]) {
  const [a, b] = duplexPair();
  const controller = new AbortController();
  const opening = createMeshSession(a, controller.signal, 30);
  if (abort) controller.abort();
  await assert.rejects(opening);
  assert(a.destroyed);
  b.destroy();
}
{
  const pair = fake(() => undefined);
  const channel = await pair.open();
  await Promise.all([
    assert.rejects(channel.prove(nonce, signal)),
    assert.rejects(channel.prove(nonce, signal)),
  ]);
  assert(pair.a.destroyed);
  pair.b.destroy();
}
for (const hung of [true, false]) {
  const [a, b] = duplexPair();
  const done = acceptMeshSession(b, "hub", privateKey, signal, ms).catch(
    () => undefined,
  );
  const channel = await createMeshSession(a, signal, hung ? 100 : ms);
  await channel.prove(nonce, signal);
  let count = 0;
  a.once("close", () => count++);
  if (hung) replace(a, "_destroy", () => undefined);
  const first = channel.close();
  assert.equal(channel.close(), first);
  if (hung) await assert.rejects(Promise.resolve(first));
  else {
    await first;
    assert.equal(count, 1);
  }
  await done;
}
{
  const sockets: Socket[] = [];
  const patch = replace(Socket.prototype, "connect", function (this: Socket) {
    sockets.push(this);
    return this;
  });
  assert.equal(await probeTcp(host, 1, signal, 10), false);
  const [late] = sockets;
  assert(late?.destroyed);
  late.emit("connect");
  assert(late.destroyed);
  const controller = new AbortController();
  const pending = connectMeshTcp(host, 1, controller.signal, ms);
  controller.abort();
  await assert.rejects(pending);
  assert(sockets[1]?.destroyed);
  await assert.rejects(probeTcp(host, 1, controller.signal, ms));
  assert.equal(sockets.length, 2);
  patch();
}
for (const legacy of [true, false]) {
  const [a, b] = duplexPair();
  if (legacy) {
    const server = createServer({
      ...meshCertificate(),
      maxVersion: "TLSv1.2",
    });
    server.emit("connection", b);
  } else b.write("plaintext");
  await assert.rejects(createMeshSession(a, signal, ms));
  assert(a.destroyed);
  b.destroy();
}
{
  const [a, b] = duplexPair();
  const control = new AbortController();
  const waiting = acceptMeshSession(
    a,
    "worker",
    privateKey,
    control.signal,
    ms,
  );
  control.abort();
  await assert.rejects(waiting);
  assert(a.destroyed);
  b.destroy();
}
{
  const [a, b] = duplexPair();
  const gone = once(a, "close");
  const server = createServer(meshCertificate(), (socket) => {
    socket.on("error", () => undefined);
    socket.write(Buffer.from([2]));
  });
  server.emit("connection", b);
  const channel = await createMeshSession(a, signal, ms);
  await gone;
  assert(a.destroyed);
  await assert.rejects(channel.prove(nonce, signal));
  b.destroy();
}
{
  const pair = fake((socket, challenge) => {
    socket.write(
      response(signMeshProof(binding(socket), "hub", privateKey, challenge)),
    );
  });
  const channel = await pair.open();
  const later = globalThis.setImmediate;
  const restore = replace(globalThis, "setImmediate", (run: () => void) => {
    restore();
    pair.a.emit("close");
    return later(run);
  });
  const proof = await channel.prove(nonce, signal);
  assert.equal((proof as Uint8Array).length, 64);
  await channel.close();
  pair.a.destroy();
  pair.b.destroy();
}
for (const kind of ["version", "reuse", "shortExport"] as const) {
  for (const side of ["client", "server"] as const) {
    const patch =
      kind === "version"
        ? replace(TLSSocket.prototype, "getProtocol", () => "TLSv1.2")
        : kind === "reuse"
          ? replace(TLSSocket.prototype, "isSessionReused", () => true)
          : replace(TLSSocket.prototype, "exportKeyingMaterial", () =>
              Buffer.alloc(16),
            );
    const { a, b } = side === "client" ? fake(() => undefined) : raw();
    if (side === "server")
      connect({ socket: a, rejectUnauthorized: false }).on(
        "error",
        () => undefined,
      );
    const call =
      side === "server"
        ? acceptMeshSession(b, "hub", privateKey, signal, 60_000)
        : createMeshSession(a, signal, 60_000);
    await assert.rejects(
      Promise.race([call, delay(ms, undefined, { ref: false })]),
    );
    assert(side === "server" ? b.destroyed : a.destroyed);
    patch();
    a.destroy();
    b.destroy();
  }
}
for (const kind of ["aborted", "short", "long", "closing"] as const) {
  const pair = fake(() => undefined);
  const channel = await pair.open();
  const aborted = new AbortController();
  aborted.abort();
  if (kind === "closing") await channel.close();
  await assert.rejects(
    channel.prove(
      kind === "short"
        ? Buffer.alloc(31)
        : kind === "long"
          ? Buffer.alloc(33)
          : nonce,
      kind === "aborted" ? aborted.signal : signal,
    ),
  );
  assert(pair.a.destroyed);
  pair.b.destroy();
}
for (const side of ["client", "server"] as const) {
  for (const preset of ["aborted", "closed"] as const) {
    const [a, b] = duplexPair();
    const control = new AbortController();
    if (preset === "aborted") control.abort();
    else {
      a.destroy();
      await once(a, "close");
    }
    const call =
      side === "client"
        ? createMeshSession(a, control.signal, ms)
        : acceptMeshSession(a, "hub", privateKey, control.signal, ms);
    await assert.rejects(call);
    b.destroy();
  }
}
for (let i = 0; i < 20; i++) {
  const { serialNumber } = new X509Certificate(meshCertificate().cert);
  assert(serialNumber.length <= 32);
  assert(BigInt("0x" + serialNumber) > 0n);
  if (serialNumber.length === 32)
    assert(parseInt(serialNumber.slice(0, 2), 16) < 0x80);
}
{
  const [a, b] = duplexPair();
  const done = acceptMeshSession(b, "hub", privateKey, signal, ms);
  const channel = await createMeshSession(a, signal, 40);
  await channel.prove(nonce, signal);
  await delay(90);
  assert(!a.destroyed);
  await channel.close();
  await done;
}
{
  const [a, b] = duplexPair();
  const done = acceptMeshSession(b, "hub", privateKey, signal, 40);
  const channel = await createMeshSession(a, signal, ms);
  await channel.prove(nonce, signal);
  await done;
  assert(b.destroyed);
  await channel.close();
}
{
  const [a, b] = duplexPair();
  const control = new AbortController();
  const done = acceptMeshSession(b, "hub", privateKey, control.signal, ms);
  const channel = await createMeshSession(a, control.signal, ms);
  await channel.prove(nonce, signal);
  const hang = replace(a, "_destroy", () => undefined);
  const closed = channel.close();
  control.abort();
  await assert.rejects(Promise.resolve(closed));
  await assert.rejects(done);
  a.emit("error", new Error("late"));
  b.emit("error", new Error("late"));
  hang();
  a.destroy();
  b.destroy();
}
{
  const [a, b] = duplexPair();
  const control = new AbortController();
  const done = acceptMeshSession(b, "hub", privateKey, signal, ms);
  const channel = await createMeshSession(a, control.signal, ms);
  await channel.prove(nonce, control.signal);
  control.abort();
  assert(a.destroyed);
  await assert.rejects(Promise.resolve(channel.close()));
  await done.catch(() => undefined);
  b.destroy();
}
{
  assert.equal(clampMs(0), 1);
  assert.equal(clampMs(-5), 1);
  assert.equal(clampMs(Number.NaN), 1);
  assert.equal(clampMs(Number.POSITIVE_INFINITY), 60_000);
  assert.equal(clampMs(250), 250);
}
for (const cancelled of [false, true]) {
  const peer = Promise.withResolvers<TLSSocket>();
  const pair = fake((socket, challenge) => {
    socket.write(
      response(signMeshProof(binding(socket), "hub", privateKey, challenge)),
    );
    peer.resolve(socket);
  });
  const channel = await createMeshSession(pair.a, signal, 200);
  const request = new AbortController();
  await channel.prove(nonce, request.signal);
  const stalled = replace(pair.a, "_destroy", () => undefined);
  if (cancelled) request.abort();
  (await peer.promise).write("x");
  while (!pair.a.destroyed) await tick();
  const outcome = Promise.resolve(channel.close()).then(
    () => "closed",
    () => "rejected",
  );
  assert.equal(await Promise.race([outcome, delay(20, "waiting")]), "waiting");
  assert.equal(await Promise.race([outcome, delay(2000, "hung")]), "rejected");
  stalled();
  pair.b.destroy();
}
{
  const [a, b] = duplexPair();
  const done = acceptMeshSession(b, "hub", publicKey, signal, 200);
  const channel = await createMeshSession(a, signal, ms);
  const stalled = replace(b, "_destroy", () => undefined);
  const proving = Promise.resolve(channel.prove(nonce, signal));
  void proving.catch(() => undefined);
  await assert.rejects(done);
  stalled();
  a.destroy();
  await assert.rejects(proving);
}
