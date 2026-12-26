import type { KeyObject } from "node:crypto";
import { createServer } from "node:net";
import { duplexPair } from "node:stream";
import {
  acceptMeshSession,
  createMeshSession,
} from "../../src/assembly/mesh-session.ts";
import { connectMeshTcp, probeTcp } from "../../src/assembly/mesh-tcp.ts";
import type { TransportAdapter } from "../../src/ports/node-mesh.ts";
export const host = "127.0.0.1";
export function adapter(
  role: "hub" | "worker",
  key: KeyObject,
  tcp: boolean,
): TransportAdapter {
  const server = createServer((socket) => {
    void acceptMeshSession(
      socket,
      role,
      key,
      new AbortController().signal,
      1500,
    ).catch(() => undefined);
  });
  let port = 0;
  return {
    kind: "tailscale",
    async probe(_, ms, signal) {
      if (!tcp) return true;
      await new Promise<void>((resolve) => server.listen(0, host, resolve));
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("missing address");
      port = address.port;
      const ready = await probeTcp(host, port, signal, ms);
      if (!ready) server.close();
      return ready;
    },
    async connect(_, signal) {
      if (tcp) {
        try {
          return await connectMeshTcp(host, port, signal, 1500);
        } finally {
          server.close();
        }
      }
      const [a, b] = duplexPair();
      void acceptMeshSession(b, role, key, signal, 1500).catch(() => undefined);
      return createMeshSession(a, signal, 1500);
    },
  };
}
