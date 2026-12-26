import type { KeyObject } from "node:crypto";
import type { Duplex } from "node:stream";
import { connect, createServer, type Server, type TLSSocket } from "node:tls";
import { type MeshChannel, signMeshProof } from "../ports/node-mesh.ts";
import { meshCertificate } from "./mesh-certificate.ts";

const versions = { minVersion: "TLSv1.3", maxVersion: "TLSv1.3" } as const;
type Identity = { role: "worker" | "hub"; privateKey: KeyObject };
function session(
  raw: Duplex,
  signal: AbortSignal,
  ms: number,
  identity?: Identity,
) {
  const ready = Promise.withResolvers<MeshChannel>();
  const closed = Promise.withResolvers<void>();
  const proof = Promise.withResolvers<Buffer>();
  void closed.promise.catch(() => undefined);
  void proof.promise.catch(() => undefined);
  let server: Server | undefined;
  let socket: TLSSocket | undefined;
  let request: AbortSignal | undefined;
  let binding = "";
  let frame = Buffer.alloc(0);
  let answered = false;
  let closing = false;
  let failed = false;
  const error = new Error("Mesh session failed");
  const timer = setTimeout(expire, ms);
  const destroyRaw = () => raw.destroy();
  function clientReady() {
    if (socket) {
      socket.off("error", fail);
      secure(socket);
    }
  }
  function cleanup() {
    clearTimeout(timer);
    signal.removeEventListener("abort", fail);
    request?.removeEventListener("abort", fail);
    raw.off("end", destroyRaw).off("close", finish).off("error", fail);
    socket
      ?.off("secureConnect", clientReady)
      .off("data", receive)
      .off("error", fail)
      .off("end", end);
    server
      ?.off("tlsClientError", fail)
      .off("error", fail)
      .off("secureConnection", secure);
  }
  function finish() {
    cleanup();
    ready.reject(error);
    proof.reject(error);
    if (identity && (!answered || failed)) closed.reject(error);
    else closed.resolve();
    closing = true;
  }
  function fail() {
    failed = true;
    closing = true;
    ready.reject(error);
    proof.reject(error);
    socket?.destroy();
    raw.destroy();
  }
  function expire() {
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
      socket?.end(() => raw.destroy());
    }
    return closed.promise;
  }
  async function prove(nonce: Uint8Array, cancel: AbortSignal) {
    if (request || closing || cancel.aborted || nonce.length !== 32) {
      fail();
      throw error;
    }
    request = cancel;
    cancel.addEventListener("abort", fail, { once: true });
    socket?.write(Buffer.concat([Buffer.from([1]), nonce]));
    return proof.promise;
  }
  function receive(chunk: Buffer) {
    const size = identity ? 33 : 65;
    if (
      closing ||
      answered ||
      (!identity && !request) ||
      frame.length + chunk.length > size
    )
      return fail();
    frame = Buffer.concat([frame, chunk]);
    if (frame[0] !== (identity ? 1 : 2)) return fail();
    if (frame.length < size) return;
    answered = true;
    const bytes = frame.subarray(1);
    if (!identity) {
      setImmediate(() => {
        request?.removeEventListener("abort", fail);
        proof.resolve(bytes);
      });
      return;
    }
    try {
      const signature = signMeshProof(
        { binding },
        identity.role,
        identity.privateKey,
        bytes,
      );
      socket?.write(Buffer.concat([Buffer.from([2]), signature]));
    } catch {
      fail();
    }
  }
  function secure(stream: TLSSocket) {
    socket = stream;
    stream.on("error", fail);
    try {
      if (
        closing ||
        stream.isSessionReused() ||
        stream.getProtocol() !== "TLSv1.3"
      )
        return fail();
      const material = stream.exportKeyingMaterial(
        32,
        "EXPORTER-Channel-Binding",
        Buffer.alloc(0),
      );
      if (material.length !== 32) return fail();
      binding = material.toString("base64url");
      stream.on("data", receive).once("end", end);
      if (!identity)
        ready.resolve(
          Object.freeze({ encrypted: true, binding, prove, close }),
        );
    } catch {
      fail();
    }
  }
  raw.on("error", fail).once("close", finish);
  signal.addEventListener("abort", fail, { once: true });
  try {
    if (raw.closed) finish();
    else if (signal.aborted || raw.destroyed) fail();
    else if (identity) {
      server = createServer({
        ...versions,
        ...meshCertificate(),
        handshakeTimeout: ms,
      });
      server
        .on("error", fail)
        .on("tlsClientError", fail)
        .once("secureConnection", secure);
      server.emit("connection", raw);
    } else {
      const client = connect({
        ...versions,
        socket: raw,
        rejectUnauthorized: false,
      });
      socket = client;
      client.once("error", fail).once("secureConnect", clientReady);
    }
  } catch {
    fail();
  }
  if (identity) void ready.promise.catch(() => undefined);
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
