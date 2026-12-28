import type { KeyObject } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import type { Duplex } from "node:stream";
import { ForgeFailure } from "../contract/failure.ts";
import {
  type MeshNodeConfig,
  resolvePinnedPeer,
} from "../contract/mesh-config.ts";
import {
  acceptMeshExchange,
  createMeshExchange,
  type MeshAnswer,
  type MeshExchangeChannel,
  type MeshLimits,
} from "./mesh-exchange.ts";
import { type LanOptions, meshLan } from "./mesh-lan.ts";
import { meshSsh, type SshOptions } from "./mesh-ssh.ts";
import { meshTailscale, type TailscaleOptions } from "./mesh-tailscale.ts";
import { type MeshRoute, openMesh, type StopOptions } from "./node-mesh.ts";

const host = "127.0.0.1";
const maxConnections = 16;
const maxConnectionsPerDevice: number = maxConnections / 2;
export type MeshNodeDeps = StopOptions &
  Pick<LanOptions, "lookup"> &
  Pick<TailscaleOptions, "process" | "env" | "cwd" | "dialAddressOverride"> &
  Pick<SshOptions, "localPort" | "probeTcp" | "connectMs"> & {
    limits?: MeshLimits;
  };

function refused(message: string) {
  return new ForgeFailure({ code: "INPUT_INVALID", message, retry: "never" });
}
function activePeer(config: MeshNodeConfig, nodeId: string) {
  return config.role === "off" ? undefined : resolvePinnedPeer(config, nodeId);
}
export function peerRoutes(
  config: MeshNodeConfig,
  nodeId: string,
  { limits, lookup, ...deps }: MeshNodeDeps,
): MeshRoute<MeshExchangeChannel>[] {
  const peer = activePeer(config, nodeId);
  if (!peer) return [];
  const { lan, tailscale, ssh } = config.transports;
  const open = (duplex: Duplex, signal: AbortSignal, ms: number) =>
    createMeshExchange(duplex, signal, ms, limits);
  return [
    peer.lan &&
      meshLan({ ...lan, endpoint: peer.lan, ...(lookup && { lookup }) }, open),
    peer.tailscale &&
      meshTailscale({ ...deps, ...tailscale, ...peer.tailscale }, open),
    peer.ssh && meshSsh({ ...deps, ...ssh, ...peer.ssh }, open),
  ].filter((route) => route !== undefined);
}
export async function withPeer<T>(
  config: MeshNodeConfig,
  nodeId: string,
  self: { privateKey: KeyObject },
  deps: MeshNodeDeps,
  signal: AbortSignal,
  use: (channel: MeshExchangeChannel) => Promise<T>,
): Promise<T> {
  const peer = activePeer(config, nodeId);
  const { role, nodeId: ownId } = config;
  if (!peer || role === "off" || !ownId)
    throw refused("Mesh is off or the peer is not in its settings");
  const identity = { nodeId: ownId, role, privateKey: self.privateKey };
  const routes = peerRoutes(config, nodeId, deps);
  return openMesh(peer, routes, signal, async (channel) => {
    await channel.authenticate(identity, peer, signal);
    return use(channel);
  });
}
export function deviceShare(): NonNullable<MeshAnswer["admit"]> {
  const open = new Map<string, number>();
  return (nodeId: string, connection: AbortSignal) => {
    connection.throwIfAborted();
    const count = open.get(nodeId) ?? 0;
    if (count >= maxConnectionsPerDevice)
      throw new Error("Too many connections from one device");
    open.set(nodeId, count + 1);
    const leave = () => open.set(nodeId, (open.get(nodeId) ?? 1) - 1);
    connection.addEventListener("abort", leave, { once: true });
  };
}
export interface MeshListener {
  port: number;
  closed: Promise<void>;
  close(): Promise<void>;
}
export async function listenMesh(
  config: MeshNodeConfig,
  { privateKey, handle }: Pick<MeshAnswer, "privateKey" | "handle">,
  deps: {
    current?: () => MeshNodeConfig;
    port: number;
    timeoutMs?: number;
    limits?: MeshLimits;
  },
  signal: AbortSignal,
): Promise<MeshListener> {
  const { role } = config;
  if (!config.enabled || role === "off") throw refused("Mesh is off");
  signal.throwIfAborted();
  const current = deps.current ?? (() => config);
  const admit = deviceShare();
  const ended = new AbortController();
  const closed = Promise.withResolvers<void>();
  const server = createServer((socket) => {
    const { timeoutMs = 1500, limits } = deps;
    let pinned: ReturnType<typeof activePeer>;
    function checkTrust() {
      if (!pinned) throw refused("Unknown device");
      const peer = activePeer(current(), pinned.nodeId);
      if (
        peer?.role !== pinned.role ||
        peer.publicKeyPem !== pinned.publicKeyPem
      )
        throw refused("Device trust changed");
    }
    function lookup(nodeId: string) {
      pinned = activePeer(current(), nodeId);
      if (pinned && deps.current && !socket.destroyed) {
        const monitor = setInterval(() => {
          try {
            checkTrust();
          } catch {
            socket.destroy();
          }
        }, 100);
        socket.once("close", () => clearInterval(monitor));
      }
      return pinned;
    }
    const answer: MeshAnswer = {
      role,
      privateKey,
      lookup,
      admit,
      async handle(...args) {
        checkTrust();
        const reply = await handle(...args);
        checkTrust();
        return reply;
      },
    };
    void acceptMeshExchange(
      socket,
      answer,
      ended.signal,
      timeoutMs,
      limits,
    ).catch(() => socket.destroy());
  });
  server.maxConnections = maxConnections;
  function stop() {
    signal.removeEventListener("abort", stop);
    ended.abort();
    server.close();
  }
  function close() {
    stop();
    return closed.promise;
  }
  server.once("close", closed.resolve);
  server.listen(deps.port, host);
  await once(server, "listening");
  server.on("error", stop);
  signal.addEventListener("abort", stop, { once: true });
  const address = server.address();
  if (signal.aborted || !address || typeof address === "string") {
    await close();
    signal.throwIfAborted();
    throw new Error("Mesh listener has no port");
  }
  return { port: address.port, closed: closed.promise, close };
}
