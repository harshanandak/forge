import { isIPv4 } from "node:net";
import type { ProcessPort } from "../ports/process.ts";
import type { MeshChannel } from "../ports/node-mesh.ts";
import { literal, tcpRoute } from "./mesh-lan.ts";
import type { OpenChannel } from "./mesh-tcp.ts";
import { helperRuns, type MeshRoute, type StopOptions } from "./node-mesh.ts";

export function tailAddress(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const ip = literal(value);
  return ip
    ? /^(?:100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|fd7a:115c:a1e0:)/.test(ip)
    : /^(?:[a-z0-9-]+\.)+ts\.net\.?$/i.test(value);
}
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function name(value: unknown) {
  return typeof value === "string"
    ? value.toLowerCase().replace(/\.$/, "")
    : "";
}
export interface TailscaleOptions extends StopOptions {
  enabled?: boolean;
  machine: string;
  port: number;
  process: ProcessPort;
  env: Record<string, string>;
  cwd: string;
  dialAddressOverride?: "127.0.0.1";
}
type Local = Pick<TailscaleOptions, "process" | "cwd" | "env"> & StopOptions;
async function readStatus(
  { process, cwd, env }: Local,
  helpers: ReturnType<typeof helperRuns>,
  timeoutMs: number,
  signal: AbortSignal,
) {
  try {
    const binary = process.resolve("tailscale", env);
    if (binary.kind !== "resolved") return;
    const maxOutputBytes = 1_048_576;
    const result = await helpers.run(binary, ["status", "--json"], {
      cwd,
      env,
      timeoutMs,
      signal,
      maxOutputBytes,
    }).result;
    if (
      result.exitCode !== 0 ||
      result.timedOut ||
      result.truncated ||
      Buffer.byteLength(result.stdout) > maxOutputBytes
    )
      return;
    const status: unknown = JSON.parse(result.stdout);
    return status;
  } catch {
    return undefined;
  }
}
export function meshTailscale(options: TailscaleOptions): MeshRoute | undefined;
export function meshTailscale<C extends MeshChannel>(
  options: TailscaleOptions,
  open: OpenChannel<C>,
): MeshRoute<C> | undefined;
export function meshTailscale(
  options: TailscaleOptions,
  open?: OpenChannel,
): MeshRoute | undefined {
  if (options.enabled !== true) return;
  const { machine, port, process, dialAddressOverride } = options;
  const helpers = helperRuns(process, "Tailscale", options);
  const route = tcpRoute("tailscale", open, async (_, timeoutMs, signal) => {
    if (
      !/^[a-z0-9][a-z0-9.-]*$/i.test(machine) ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535
    )
      return;
    const status = await readStatus(options, helpers, timeoutMs, signal);
    if (!record(status) || !record(status.Peer)) return;
    for (const peer of Object.values(status.Peer)) {
      if (
        !record(peer) ||
        peer.Online === false ||
        !Array.isArray(peer.TailscaleIPs)
      )
        continue;
      const dns = name(peer.DNSName);
      if (
        ![name(peer.HostName), dns, dns.split(".")[0]].includes(name(machine))
      )
        continue;
      const address: unknown = peer.TailscaleIPs.find(tailAddress);
      if (typeof address === "string")
        return {
          host:
            dialAddressOverride === "127.0.0.1"
              ? dialAddressOverride
              : (literal(address) ?? address),
          port,
        };
    }
  });
  return { ...route, stop: helpers.stop };
}
export async function tailSelf(
  options: Local,
  signal: AbortSignal,
): Promise<string | undefined> {
  const helpers = helperRuns(options.process, "Tailscale", options);
  const status = await readStatus(options, helpers, 3000, signal).finally(
    helpers.stop,
  );
  if (!record(status) || status.BackendState !== "Running") return;
  if (!record(status.Self)) return;
  const ips = status.Self.TailscaleIPs;
  if (Array.isArray(ips))
    return ips.find(
      (ip: unknown): ip is string =>
        typeof ip === "string" && isIPv4(ip) && tailAddress(ip),
    );
}
