import { onAbort } from "../contract/abort.ts";
import type { MeshChannel } from "../ports/node-mesh.ts";
import { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { clampMs, createMeshSession } from "./mesh-session.ts";

export type OpenChannel<C extends MeshChannel = MeshChannel> = (
  duplex: Duplex,
  signal: AbortSignal,
  timeoutMs: number,
) => Promise<C>;
const noop = () => undefined;
function dial(
  host: string,
  port: number,
  sig: AbortSignal,
  ms: number,
  probe: boolean,
) {
  sig.throwIfAborted();
  return new Promise<Socket | undefined>((resolve, reject) => {
    const socket = new Socket();
    let reached = false;
    let offAbort = () => {};
    const timer = setTimeout(stop, clampMs(ms));
    function cleanup() {
      clearTimeout(timer);
      offAbort();
      socket.off("error", stop).off("close", finish).off("connect", connected);
      socket.on("error", noop);
    }
    function finish() {
      cleanup();
      if (sig.aborted)
        reject(sig.reason instanceof Error ? sig.reason : new Error("Aborted"));
      else resolve(reached ? socket : undefined);
    }
    function stop() {
      socket.destroy();
    }
    function connected() {
      reached = !sig.aborted && !socket.destroyed;
      if (!reached || probe) return stop();
      cleanup();
      resolve(socket);
    }
    socket.on("error", stop).once("close", finish).once("connect", connected);
    offAbort = onAbort(sig, stop);
    try {
      socket.connect(port, host);
    } catch {
      stop();
    }
  });
}
export async function probeTcp(
  host: string,
  port: number,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<boolean> {
  return !!(await dial(host, port, signal, timeoutMs, true));
}
export async function connectMeshTcp(
  host: string,
  port: number,
  signal: AbortSignal,
  timeoutMs: number,
  open: OpenChannel = createMeshSession,
): Promise<MeshChannel> {
  const ms = clampMs(timeoutMs);
  const deadline = performance.now() + ms;
  const socket = await dial(host, port, signal, ms, false);
  const left = deadline - performance.now();
  if (left <= 0) socket?.destroy();
  if (!socket || left <= 0) throw new Error("Mesh connection failed");
  const ready = open(socket, signal, left);
  void ready.catch(() => socket.destroy());
  socket.off("error", noop);
  return ready;
}
