import type { MeshChannel } from "../ports/node-mesh.ts";
import { Socket } from "node:net";
import { createMeshSession } from "./mesh-session.ts";

function dial(
  host: string,
  port: number,
  signal: AbortSignal,
  ms: number,
  probe: boolean,
) {
  signal.throwIfAborted();
  return new Promise<Socket | undefined>((resolve, reject) => {
    const socket = new Socket();
    let reached = false;
    const timer = setTimeout(stop, ms);
    function cleanup() {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      socket.off("error", stop).off("close", finish).off("connect", connected);
    }
    function finish() {
      cleanup();
      if (signal.aborted)
        reject(
          signal.reason instanceof Error ? signal.reason : new Error("Aborted"),
        );
      else resolve(reached ? socket : undefined);
    }
    function stop() {
      socket.destroy();
    }
    function connected() {
      reached = !signal.aborted && !socket.destroyed;
      if (!reached || probe) return stop();
      cleanup();
      resolve(socket);
    }
    socket.on("error", stop).once("close", finish).once("connect", connected);
    signal.addEventListener("abort", stop, { once: true });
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
): Promise<MeshChannel> {
  const deadline = performance.now() + timeoutMs;
  const socket = await dial(host, port, signal, timeoutMs, false);
  if (!socket) throw new Error("Mesh connection failed");
  return createMeshSession(
    socket,
    signal,
    Math.max(1, deadline - performance.now()),
  );
}
