import { randomBytes, type KeyObject } from "node:crypto";
import type { Duplex } from "node:stream";
import { connect, createServer, type Server, type TLSSocket } from "node:tls";
import { type MeshChannel, signMeshProof } from "../ports/node-mesh.ts";
import { meshCertificate } from "./mesh-certificate.ts";

const versions = { minVersion: "TLSv1.3", maxVersion: "TLSv1.3" } as const;
const noop = () => undefined;
const zero = Buffer.alloc(0);
export const clampMs = (ms: number): number =>
  Math.min(60_000, Math.max(1, ms || 1));
export type Identity = { role: "worker" | "hub"; privateKey: KeyObject };
type Handoff = (s: TLSSocket, bytes: Buffer, binding: string) => Promise<void>;
export function session(
  raw: Duplex,
  sig: AbortSignal,
  t: number,
  id?: Identity,
  handoff?: Handoff,
): { ready: Promise<MeshChannel>; closed: Promise<void> } {
  const ms = clampMs(t);
  const ready = Promise.withResolvers<MeshChannel>();
  const closed = Promise.withResolvers<void>();
  const proof = Promise.withResolvers<Buffer>();
  void closed.promise.catch(noop);
  void proof.promise.catch(noop);
  let server: Server | undefined;
  let socket: TLSSocket | undefined;
  let req: AbortSignal | undefined;
  let binding = "";
  let frame = zero;
  let answered = false;
  let closing = false;
  let failed = false;
  let cleaned = false;
  const error = new Error("Mesh session failed");
  let timer = setTimeout(expire, ms);
  const destroyRaw = () => raw.destroy();
  const cancelProof = () => fail();
  function clientReady() {
    if (socket) {
      socket.off("error", fail);
      secure(socket);
    }
  }
  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    clearTimeout(timer);
    sig.removeEventListener("abort", fail);
    req?.removeEventListener("abort", cancelProof);
    raw.off("end", destroyRaw).off("close", finish).off("error", fail);
    raw.on("error", noop);
    socket?.off("secureConnect", clientReady).off("data", receive);
    socket?.off("error", fail).off("end", end).on("error", noop);
    server?.off("tlsClientError", fail).off("error", fail);
    server?.off("secureConnection", secure).on("error", noop);
    server?.on("tlsClientError", noop);
  }
  function finish() {
    cleanup();
    ready.reject(error);
    if (answered && !failed && !id) proof.resolve(frame.subarray(1));
    else proof.reject(error);
    if (id && (!answered || failed)) closed.reject(error);
    else closed.resolve();
    closing = true;
  }
  function fail() {
    if (!failed && !cleaned) {
      clearTimeout(timer);
      timer = setTimeout(expire, ms);
    }
    failed = true;
    closing = true;
    ready.reject(error);
    proof.reject(error);
    if (sig.aborted || (!answered && req?.aborted)) {
      closed.reject(error);
      cleanup();
    }
    socket?.destroy();
    raw.destroy();
  }
  function expire() {
    if (id && answered && !failed) {
      closing = true;
      cleanup();
      socket?.destroy();
      raw.destroy();
      return closed.resolve();
    }
    fail();
    closed.reject(error);
    cleanup();
  }
  function end() {
    if (!answered) return fail();
    socket?.end();
    if (raw.readableEnded) raw.destroy();
    else raw.once("end", destroyRaw);
  }
  function close() {
    if (!closing) {
      closing = true;
      proof.reject(error);
      clearTimeout(timer);
      timer = setTimeout(expire, ms);
      socket?.end(() => raw.destroy());
    }
    return closed.promise;
  }
  async function prove(nonce: Uint8Array, cancel: AbortSignal) {
    if (req || closing || cancel.aborted || nonce.length !== 32) {
      fail();
      throw error;
    }
    req = cancel;
    cancel.addEventListener("abort", cancelProof, { once: true });
    socket?.write(Buffer.concat([Buffer.from([1]), nonce]));
    return proof.promise;
  }
  function handOver(bytes: Buffer) {
    if (!handoff || !socket) return;
    cleanup();
    closed.resolve(handoff(socket, bytes, binding));
  }
  function receive(chunk: Buffer) {
    const size = id ? 33 : handoff ? 97 : 65;
    if (
      closing ||
      answered ||
      (!id && !req) ||
      frame.length + chunk.length > size
    )
      return fail();
    frame = Buffer.concat([frame, chunk]);
    if (frame[0] !== (id ? 1 : 2)) return fail();
    if (frame.length < size) return;
    answered = true;
    const bytes = frame.subarray(1);
    if (!id) {
      clearTimeout(timer);
      setImmediate(() => {
        req?.removeEventListener("abort", cancelProof);
        if (req?.aborted) fail();
        proof.resolve(bytes.subarray(0, 64));
      });
      handOver(bytes);
      return;
    }
    try {
      const signature = signMeshProof(
        { binding },
        id.role,
        id.privateKey,
        bytes,
      );
      const fresh = handoff ? randomBytes(32) : zero;
      socket?.write(Buffer.concat([Buffer.from([2]), signature, fresh]));
      handOver(fresh);
    } catch {
      fail();
    }
  }
  function secure(s: TLSSocket) {
    socket = s;
    s.on("error", fail);
    try {
      if (
        closing ||
        s.isSessionReused() ||
        s.getProtocol() !== "TLSv1.3" ||
        (!id && !s.getPeerX509Certificate())
      )
        return fail();
      const key = s.exportKeyingMaterial(32, "EXPORTER-Channel-Binding", zero);
      if (key.length !== 32) return fail();
      binding = key.toString("base64url");
      s.on("data", receive).once("end", end);
      if (!id)
        ready.resolve(
          Object.freeze({ encrypted: true, binding, prove, close }),
        );
    } catch {
      fail();
    }
  }
  raw.on("error", fail).once("close", finish);
  sig.addEventListener("abort", fail, { once: true });
  try {
    if (raw.closed) finish();
    else if (sig.aborted || raw.destroyed) fail();
    else if (id) {
      server = createServer({
        ...versions,
        ...meshCertificate(),
        handshakeTimeout: ms,
      });
      server.on("error", fail).on("tlsClientError", fail);
      server.once("secureConnection", secure);
      server.emit("connection", raw);
    } else {
      const c = connect({
        ...versions,
        socket: raw,
        rejectUnauthorized: false,
      });
      socket = c;
      c.on("error", fail).once("secureConnect", clientReady);
    }
  } catch {
    fail();
  }
  if (id) void ready.promise.catch(noop);
  return { ready: ready.promise, closed: closed.promise };
}

export function createMeshSession(
  duplex: Duplex,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<MeshChannel> {
  return session(duplex, signal, timeoutMs).ready;
}
export function acceptMeshSession(
  duplex: Duplex,
  role: Identity["role"],
  privateKey: KeyObject,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<void> {
  return session(duplex, signal, timeoutMs, { role, privateKey }).closed;
}
