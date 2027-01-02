import type { KeyObject } from "node:crypto";
import { once } from "node:events";
import { createServer, isIPv4, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { onAbort } from "../contract/abort.ts";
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
import { NODE_FILES, watchMeshFolder } from "./mesh-watch.ts";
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
    onAbort(connection, leave);
  };
}
export interface MeshListener {
  hosts: string[];
  port: number;
  closed: Promise<void>;
  close(): Promise<void>;
}
export async function listenMesh(
  config: MeshNodeConfig,
  { privateKey, handle }: Pick<MeshAnswer, "privateKey" | "handle">,
  deps: {
    bindings?: (hosts: string[], port: number) => void;
    addresses?: () => Promise<string[]>;
    schedule?: (refresh: () => Promise<void>) => () => void;
    current?: () => MeshNodeConfig;
    root?: string;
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
  const readCurrent = () => current();
  const admit = deviceShare();
  const ended = new AbortController();
  const closed = Promise.withResolvers<void>();
  const pending = new Map<string, number>();
  let total = 0;
  const accept = (socket: Socket) => {
    const ip = socket.remoteAddress ?? "";
    const count = pending.get(ip) ?? 0;
    if (
      total >= maxConnections ||
      count >= (ip === host ? (deps.addresses ? 8 : maxConnections) : 4)
    ) {
      socket.destroy();
      return;
    }
    total++;
    pending.set(ip, count + 1);
    function proven() {
      socket.off("close", proven);
      const left = (pending.get(ip) ?? 1) - 1;
      if (left) pending.set(ip, left);
      else pending.delete(ip);
    }
    socket.once("close", proven).once("close", () => {
      total--;
    });
    const { timeoutMs = 1500, limits } = deps;
    let pinned: ReturnType<typeof activePeer>;
    let stopWatch: (() => void) | undefined;
    if (deps.current) socket.once("close", () => stopWatch?.());
    function verifyPeer(latest: MeshNodeConfig) {
      if (!pinned) throw refused("Unknown device");
      const peer = activePeer(latest, pinned.nodeId);
      if (
        peer?.role !== pinned.role ||
        peer.publicKeyPem !== pinned.publicKeyPem
      )
        throw refused("Device trust changed");
    }
    function checkTrust() {
      verifyPeer(current());
    }
    function lookup(nodeId: string) {
      stopWatch?.();
      stopWatch = undefined;
      pinned = activePeer(current(), nodeId);
      if (pinned && deps.current && !socket.destroyed) {
        stopWatch = watchMeshFolder(
          deps.root,
          NODE_FILES,
          readCurrent,
          (result) => {
            try {
              if (!result.ok) throw result.error;
              verifyPeer(result.value);
            } catch {
              socket.destroy();
            }
          },
        );
      }
      return pinned;
    }
    const answer: MeshAnswer = {
      role,
      privateKey,
      lookup,
      admit(id, connection) {
        admit(id, connection);
        proven();
      },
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
  };
  const servers = new Map<string, ReturnType<typeof createServer>>();
  const draining = new Set<Promise<void>>();
  let port = deps.port;
  let cancel = () => {};
  let offAbort = () => {};
  let refreshing: Promise<void> | undefined;
  function report(action: string, ip: string) {
    process.stderr.write(`${action} ${ip} port ${port}.\n`);
  }
  function drop(ip: string) {
    const server = servers.get(ip);
    if (!server) return;
    servers.delete(ip);
    if (!ended.signal.aborted) report("Stopped listening on", ip);
    const done = once(server, "close").then(() => {
      draining.delete(done);
    });
    draining.add(done);
    recordBindings(ip);
    server.close();
  }
  function recordBindings(ip: string) {
    try {
      deps.bindings?.([...servers.keys()], port);
    } catch {
      report("Could not update listener status for", ip);
    }
  }
  async function close() {
    if (ended.signal.aborted) return closed.promise;
    offAbort();
    cancel();
    ended.abort();
    for (const ip of servers.keys()) drop(ip);
    await refreshing;
    await Promise.all(draining);
    closed.resolve();
  }
  function stop() {
    void close();
  }
  async function bind(ip: string) {
    if (!isIPv4(ip) || ip === "0.0.0.0")
      throw refused("Expected a specific IPv4 address");
    const server = createServer(accept);
    server.listen(port, ip);
    await once(server, "listening");
    servers.set(ip, server);
    server.on("error", ip === host ? stop : () => drop(ip));
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Mesh listener has no port");
    port = address.port;
    recordBindings(ip);
    if (ended.signal.aborted) drop(ip);
    ended.signal.throwIfAborted();
    signal.throwIfAborted();
  }
  async function refresh() {
    const wanted = await deps.addresses?.();
    if (!wanted || ended.signal.aborted) return;
    for (const ip of servers.keys())
      if (ip !== host && !wanted.includes(ip)) drop(ip);
    for (const ip of wanted) {
      if (servers.has(ip) || ended.signal.aborted) continue;
      try {
        await bind(ip);
        report("Listening on", ip);
      } catch {
        if (!ended.signal.aborted) report("Could not reopen", ip);
      }
    }
  }
  try {
    await bind(host);
    if (deps.addresses) {
      for (const ip of await deps.addresses()) await bind(ip);
      const schedule =
        deps.schedule ??
        ((tick) => {
          const timer = setInterval(() => void tick(), 15000);
          return () => clearInterval(timer);
        });
      cancel = schedule(
        () =>
          (refreshing ??= refresh()
            .catch(() => report("Could not refresh", host))
            .finally(() => {
              refreshing = undefined;
            })),
      );
    }
    signal.throwIfAborted();
    offAbort = onAbort(signal, stop);
    return { hosts: [...servers.keys()], port, closed: closed.promise, close };
  } catch (error) {
    await close();
    throw error;
  }
}
