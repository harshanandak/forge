import { onAbort } from "../contract/abort.ts";
import { isIP, SocketAddress } from "node:net";
import type {
  MeshChannel,
  MeshTarget,
  TransportAdapter,
} from "../ports/node-mesh.ts";
import { clampMs } from "./mesh-session.ts";
import { probeTcp, connectMeshTcp, type OpenChannel } from "./mesh-tcp.ts";

type Endpoint = { host: string; port: number };
export interface LanDiscoveryPort {
  discover(
    target: MeshTarget,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<Endpoint | undefined>;
}
export function privateLanIPv4(ip: string): boolean {
  return (
    isIP(ip) === 4 && /^(?:10|172\.(?:1[6-9]|2\d|3[01])|192\.168)\./.test(ip)
  );
}
export function literal(host: string): string | undefined {
  const raw = host.replace(/^\[([\da-f:]+)\]$/i, "$1");
  if (raw.includes("%")) return;
  if (isIP(raw) === 6)
    return new SocketAddress({ address: raw, family: "ipv6" }).address;
  if (isIP(raw) === 4) return raw;
}
export function tcpRoute(
  kind: TransportAdapter["kind"],
  open: OpenChannel | undefined,
  resolve: LanDiscoveryPort["discover"],
): TransportAdapter {
  async function attempt<T>(
    target: MeshTarget,
    ms: number,
    parent: AbortSignal,
    dial: (
      host: string,
      port: number,
      signal: AbortSignal,
      ms: number,
    ) => Promise<T>,
  ) {
    if (parent.aborted || !(ms > 0)) return;
    const control = new AbortController();
    const signal = AbortSignal.any([parent, control.signal]);
    const deadline = performance.now() + clampMs(ms);
    const timer = setTimeout(() => control.abort(), clampMs(ms));
    const stopped = Promise.withResolvers<undefined>();
    const stop = () => stopped.resolve(undefined);
    const offAbort = onAbort(signal, stop);
    try {
      const endpoint = await Promise.race([
        resolve(target, ms, signal),
        stopped.promise,
      ]);
      const left = deadline - performance.now();
      if (!endpoint || signal.aborted || left <= 0) return;
      const { host, port } = endpoint;
      if (Number.isInteger(port) && port > 0 && port <= 65535)
        return await dial(host, port, signal, left);
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
      offAbort();
    }
  }
  return {
    kind,
    async probe(target, ms, signal) {
      return (await attempt(target, ms, signal, probeTcp)) === true;
    },
    connect(target, signal) {
      return attempt(target, 1500, signal, (host, port, s, ms) =>
        connectMeshTcp(host, port, s, ms, open),
      );
    },
  };
}
export interface LanOptions {
  enabled?: boolean;
  endpoint?: Endpoint;
  discovery?: LanDiscoveryPort;
  lookup?: (host: string, signal: AbortSignal) => Promise<string>;
}
export function meshLan(options: LanOptions): TransportAdapter | undefined;
export function meshLan<C extends MeshChannel>(
  options: LanOptions,
  open: OpenChannel<C>,
): TransportAdapter<C> | undefined;
export function meshLan(
  options: LanOptions,
  open?: OpenChannel,
): TransportAdapter | undefined {
  if (options.enabled !== true) return;
  return tcpRoute("lan-mdns", open, async (target, ms, signal) => {
    const endpoint =
      options.endpoint ??
      (await options.discovery?.discover(target, ms, signal));
    if (!endpoint || signal.aborted) return;
    const { host, port } = endpoint;
    const address =
      host === "localhost"
        ? "127.0.0.1"
        : /^(?:[a-z0-9-]+\.)+local\.?$/i.test(host)
          ? await options.lookup?.(host, signal)
          : host;
    const ip = address && literal(address);
    if (!ip || ip.startsWith("fd7a:115c:a1e0:")) return;
    if (
      ip === "::1" ||
      ip === "127.0.0.1" ||
      privateLanIPv4(ip) ||
      ip.startsWith("169.254.") ||
      /^(?:f[cd][\da-f]{2}|fe[89ab][\da-f]):/.test(ip)
    )
      return { host: ip, port };
  });
}
