import { createPublicKey, sign, verify } from "node:crypto";
import type { Duplex } from "node:stream";
import type { TLSSocket } from "node:tls";
import {
  meshCallerTranscript,
  meshTranscript,
  type MeshChannel,
  type Peer,
} from "../ports/node-mesh.ts";
import { clampMs, session, type Identity } from "./mesh-session.ts";

const callerBytes = 1024;
const unprovenCallerMs = 5000;
const signatureBytes = 64;
const empty: Buffer = Buffer.alloc(0);
const error = new Error("Mesh session failed");
export interface MeshLimits {
  messageBytes?: number;
  requestBytes?: number;
  requests?: Record<string, { bytes: number; exchangeMs: number }>;
  idleMs?: number;
  exchangeMs?: number;
}
export interface MeshExchangeChannel extends MeshChannel {
  authenticate(
    self: Identity & { nodeId: string },
    target: Peer,
    signal: AbortSignal,
  ): Promise<void>;
  exchange(request: Uint8Array, signal: AbortSignal): Promise<Uint8Array>;
}
export interface MeshAnswer extends Identity {
  lookup(nodeId: string): Peer | undefined;
  admit?(nodeId: string, connection: AbortSignal): void;
  handle(
    request: Uint8Array,
    peer: Readonly<Peer & { nodeId: string }>,
    signal: AbortSignal,
  ): Uint8Array | Promise<Uint8Array>;
}

type FrameLimits = Required<Omit<MeshLimits, "requests">> & {
  callerMs: number;
  closeMs: number;
};
export function checkedLimits(
  limits: MeshLimits,
  timeoutMs: number,
): FrameLimits {
  const messageBytes = limits.messageBytes ?? 1024 * 1024;
  const requestBytes = limits.requestBytes ?? messageBytes;
  if ([messageBytes, requestBytes].some((bytes) => bytes !== bytes >>> 0))
    throw new Error("Invalid mesh message limit");
  const exchangeMs = clampMs(limits.exchangeMs ?? 30_000);
  return {
    messageBytes,
    requestBytes,
    callerMs: Math.min(exchangeMs, unprovenCallerMs),
    closeMs: clampMs(timeoutMs),
    idleMs: clampMs(limits.idleMs ?? 30_000),
    exchangeMs,
  };
}

interface FrameLink {
  done: Promise<void>;
  over: AbortSignal;
  arm(rest: boolean, ms?: number): void;
  close(): Promise<void>;
  fail(this: void): void;
  read(limit: number): Promise<Buffer>;
  reply(bytes: Uint8Array, limit: number): Promise<void>;
  send(bytes: Uint8Array, limit: number): Promise<void>;
}
export function openLink(
  socket: TLSSocket,
  raw: Duplex,
  signal: AbortSignal,
  limits: ReturnType<typeof checkedLimits>,
): FrameLink {
  const done = Promise.withResolvers<void>();
  void done.promise.catch(() => undefined);
  const over = new AbortController();
  const head = Buffer.alloc(4);
  let body = empty;
  let headSize = 0;
  let bodySize = 0;
  let pending: (PromiseWithResolvers<Buffer> & { limit: number }) | undefined;
  let idle = false;
  let replying = false;
  let deadline = Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function stop(clean: boolean) {
    if (over.signal.aborted) return;
    clearTimeout(timer);
    signal.removeEventListener("abort", fail);
    socket.off("data", receive).off("end", left);
    for (const stream of [socket, raw])
      stream.off("error", fail).off("close", fail);
    socket.destroy();
    raw.destroy();
    pending?.reject(error);
    pending = undefined;
    if (clean) done.resolve();
    else done.reject(error);
    over.abort(error);
  }
  const fail = () => stop(false);
  const left = () => (replying ? undefined : stop(idle));
  function arm(rest: boolean, ms = limits[rest ? "idleMs" : "exchangeMs"]) {
    if (performance.now() >= deadline) fail();
    if (over.signal.aborted) return;
    idle = rest;
    deadline = performance.now() + ms;
    clearTimeout(timer);
    timer = setTimeout(fail, ms);
  }
  function receive(chunk: Buffer) {
    if (idle) arm(false);
    replying = false;
    if (!pending || performance.now() >= deadline) return fail();
    let used = 0;
    if (headSize < head.length) {
      used = chunk.copy(head, headSize);
      headSize += used;
      if (headSize < head.length) return;
      const length = head.readUInt32BE();
      if (length > pending.limit) return fail();
      body = Buffer.alloc(length);
    }
    if (chunk.length - used > body.length - bodySize) return fail();
    bodySize += chunk.copy(body, bodySize, used);
    if (bodySize < body.length) return;
    pending.resolve(body);
    pending = undefined;
    body = empty;
    headSize = 0;
    bodySize = 0;
  }
  async function read(limit: number) {
    over.signal.throwIfAborted();
    pending = { ...Promise.withResolvers<Buffer>(), limit };
    return pending.promise;
  }
  async function send(bytes: Uint8Array, limit: number) {
    over.signal.throwIfAborted();
    if (bytes.length > limit || performance.now() >= deadline) throw error;
    const size = Buffer.alloc(4);
    size.writeUInt32BE(bytes.length);
    const sent = Promise.withResolvers<void>();
    socket.write(Buffer.concat([size, bytes]), (failure) =>
      failure ? sent.reject(error) : sent.resolve(),
    );
    return sent.promise;
  }
  async function reply(bytes: Uint8Array, limit: number) {
    replying = true;
    await send(bytes, limit);
    arm(replying);
    replying = false;
    if (socket.readableEnded) left();
  }
  function close() {
    if (!idle) fail();
    arm(true, limits.closeMs);
    socket.end(() => stop(true));
    return done.promise;
  }
  signal.addEventListener("abort", fail, { once: true });
  socket.on("data", receive).once("end", left);
  for (const stream of [socket, raw])
    stream.on("error", fail).on("close", fail);
  if (raw.destroyed || signal.aborted) fail();
  const ended = { done: done.promise, over: over.signal };
  return { ...ended, arm, close, fail, read, reply, send };
}
type Link = ReturnType<typeof openLink>;

export async function createMeshExchange(
  duplex: Duplex,
  signal: AbortSignal,
  timeoutMs: number,
  options: MeshLimits = {},
): Promise<MeshExchangeChannel> {
  const limits = checkedLimits(options, timeoutMs);
  const { messageBytes } = limits;
  let link: Link | undefined;
  let state: "proved" | "busy" | "ready" = "proved";
  let challenge = empty;
  let answer = empty;
  function take(socket: TLSSocket, bytes: Buffer) {
    answer = bytes;
    link = openLink(socket, duplex, signal, limits);
    link.arm(true);
    return link.done;
  }
  const base = await session(duplex, signal, timeoutMs, undefined, take).ready;
  const { binding } = base;
  const close = () => (link ? link.close() : base.close());
  async function step(
    from: typeof state,
    message: () => Uint8Array,
    sendLimit: number,
    replyLimit: number,
    cancel: AbortSignal,
  ) {
    const active = link;
    if (!active) {
      void close();
      throw error;
    }
    cancel.addEventListener("abort", active.fail, { once: true });
    try {
      if (state !== from || cancel.aborted) throw error;
      state = "busy";
      active.arm(false);
      const [, reply] = await Promise.all([
        active.send(message(), sendLimit),
        active.read(replyLimit),
      ]);
      active.arm(true);
      active.over.throwIfAborted();
      state = "ready";
      return reply;
    } catch {
      active.fail();
      throw error;
    } finally {
      cancel.removeEventListener("abort", active.fail);
    }
  }
  const channel: MeshExchangeChannel = {
    ...base,
    close,
    prove(nonce, cancel) {
      challenge = Buffer.from(nonce);
      return base.prove(nonce, cancel);
    },
    async authenticate({ nodeId, role, privateKey }, target, cancel) {
      const identify = () => {
        const proof = answer.subarray(0, signatureBytes);
        const proved = meshTranscript(target, binding, challenge);
        if (!verify(null, proved, target.publicKey, proof)) throw error;
        const claim = meshCallerTranscript(
          { nodeId, role, publicKey: createPublicKey(privateKey) },
          target.publicKey,
          binding,
          answer.subarray(signatureBytes),
        );
        const signature = sign(null, claim, privateKey);
        return Buffer.concat([signature, Buffer.from(nodeId)]);
      };
      await step("proved", identify, callerBytes, 0, cancel);
    },
    exchange(request, cancel) {
      return step("ready", () => request, messageBytes, messageBytes, cancel);
    },
  };
  return Object.freeze(channel);
}

function verifyCaller(
  message: Buffer,
  answer: MeshAnswer,
  binding: string,
  nonce: Buffer,
) {
  const nodeId = message.subarray(signatureBytes).toString();
  const pinned = answer.lookup(nodeId);
  if (!pinned) throw error;
  const claim = meshCallerTranscript(
    { ...pinned, nodeId },
    createPublicKey(answer.privateKey),
    binding,
    nonce,
  );
  const signature = message.subarray(0, signatureBytes);
  if (!verify(null, claim, pinned.publicKey, signature)) throw error;
  const { role, publicKey } = pinned;
  return Object.freeze({ nodeId, role, publicKey });
}

export async function acceptMeshExchange(
  duplex: Duplex,
  answer: MeshAnswer,
  signal: AbortSignal,
  timeoutMs: number,
  options: MeshLimits = {},
): Promise<void> {
  const limits = checkedLimits(options, timeoutMs);
  async function serve(link: Link, binding: string, nonce: Buffer) {
    link.arm(false, limits.callerMs);
    const message = await link.read(callerBytes);
    const peer = verifyCaller(message, answer, binding, nonce);
    answer.admit?.(peer.nodeId, link.over);
    let reply: Uint8Array = empty;
    for (;;) {
      const [request] = await Promise.all([
        link.read(
          Math.max(
            limits.requestBytes,
            ...Object.values(options.requests ?? {}).map((x) => x.bytes),
          ),
        ),
        link.reply(reply, limits.messageBytes),
      ]);
      link.over.throwIfAborted();
      const match = Object.entries(options.requests ?? {}).find(([key]) =>
        request.subarray(0, key.length).equals(Buffer.from(key)),
      )?.[1];
      if (request.length > (match?.bytes ?? limits.requestBytes)) throw error;
      if (match) link.arm(false, match.exchangeMs);
      reply = await answer.handle(request, peer, link.over);
    }
  }
  await session(duplex, signal, timeoutMs, answer, (socket, nonce, binding) => {
    const link = openLink(socket, duplex, signal, limits);
    void serve(link, binding, nonce).catch(link.fail);
    return link.done;
  }).closed;
}
