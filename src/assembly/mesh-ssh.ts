import { isIPv6 } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import type { MeshChannel, TransportAdapter } from "../ports/node-mesh.ts";
import type { ProcessPort } from "../ports/process.ts";
import { sshTunnelArgs, tunnelEnvironment } from "./remote-connect.ts";
import { probeTcp, connectMeshTcp, type OpenChannel } from "./mesh-tcp.ts";
import { clampMs } from "./mesh-session.ts";

export type SshOptions = {
  enabled?: boolean;
  destination: string;
  sshPort: number;
  localPort: number;
  servePort: number;
  knownHostsFile?: string;
  process: ProcessPort;
  cwd: string;
  env: Record<string, string>;
  probeTcp?: typeof probeTcp;
  teardownMs?: number;
  onStartupError?: (error: Error) => void;
  onCloseError?: (error: Error) => void;
};
function destinationParts(destination: string) {
  const parts =
    /^(?:([a-z0-9_][a-z0-9_.-]*)@)?(\[[a-f0-9:]+\]|[a-z0-9][a-z0-9.-]*|[a-f0-9:]+)$/i.exec(
      destination,
    );
  if (!parts?.[2]) return;
  const host = parts[2].replace(/^\[(.*)\]$/, "$1");
  if ((parts[2].startsWith("[") || host.includes(":")) && !isIPv6(host)) return;
  return { host, destination: parts[1] ? parts[1] + "@" + host : host };
}
function argumentsFor(options: SshOptions, destination: string) {
  const { sshPort, localPort, servePort, knownHostsFile } = options;
  const flags = [
    "StrictHostKeyChecking=yes",
    "ForwardAgent=no",
    "ControlMaster=no",
    "ControlPath=none",
    "PermitLocalCommand=no",
    "RequestTTY=no",
    "Tunnel=no",
    "IdentitiesOnly=yes",
    "UpdateHostKeys=no",
  ];
  if (knownHostsFile) flags.push("UserKnownHostsFile=" + knownHostsFile);
  return [
    "-F",
    "none",
    ...flags.flatMap((flag) => ["-o", flag]),
    ...sshTunnelArgs(destination, sshPort, localPort, servePort).slice(0, -1),
    "--",
    destination,
  ];
}
async function boundedProbe(
  probe: typeof probeTcp,
  host: string,
  port: number,
  parent: AbortSignal,
  ms: number,
) {
  if (parent.aborted || !(ms > 0)) return false;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), clampMs(ms));
  const signal = AbortSignal.any([parent, timeout.signal]);
  const stopped = Promise.withResolvers<boolean>();
  const stop = () => stopped.resolve(false);
  signal.addEventListener("abort", stop, { once: true });
  try {
    return (
      (await Promise.race([stopped.promise, probe(host, port, signal, ms)])) &&
      !signal.aborted
    );
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}
export function meshSsh(options: SshOptions): TransportAdapter | undefined;
export function meshSsh<C extends MeshChannel>(
  options: SshOptions,
  open: OpenChannel<C>,
): TransportAdapter<C> | undefined;
export function meshSsh(
  options: SshOptions,
  open?: OpenChannel,
): TransportAdapter | undefined {
  if (options.enabled !== true) return;
  const {
    sshPort,
    localPort,
    servePort,
    knownHostsFile,
    process,
    cwd,
    probeTcp: probe = probeTcp,
  } = options;
  const peer = destinationParts(options.destination);
  if (
    !peer ||
    ![sshPort, localPort, servePort].every(
      (p) => Number.isInteger(p) && p > 0 && p <= 65535,
    ) ||
    (knownHostsFile !== undefined &&
      !/^(?!none$)[a-z0-9_./:\\-]+$/i.test(knownHostsFile))
  )
    return;
  const env = tunnelEnvironment(
    { transport: "ssh", cwd, home: options.env.HOME ?? "", servePort },
    options.env,
  );
  const args = argumentsFor(options, peer.destination);
  function resolve() {
    if (env.PATH) return process.resolve("ssh", env);
    return undefined;
  }
  return {
    kind: "ssh-opentunnel",
    async probe(_, ms, signal) {
      if (signal.aborted || resolve()?.kind !== "resolved") return false;
      return await boundedProbe(probe, peer.host, sshPort, signal, ms);
    },
    async connect(_, parent) {
      parent.throwIfAborted();
      const binary = resolve();
      if (binary?.kind !== "resolved") return;
      const tunnel = new AbortController();
      const signal = AbortSignal.any([parent, tunnel.signal]);
      let failure = "SSH readiness timeout";
      const child = process
        .run(binary, args, {
          cwd,
          env,
          signal,
          timeoutMs: 60000,
          maxOutputBytes: 65536,
        })
        .then(
          (result) => {
            if (!signal.aborted)
              failure = result.timedOut
                ? "SSH process timed out"
                : result.exitCode === null
                  ? "SSH stopped before readiness"
                  : `SSH exited before readiness (exit ${result.exitCode})`;
            return result.supervision?.confirmed !== false;
          },
          () => {
            if (!signal.aborted) failure = "SSH process failed to start";
            return false;
          },
        )
        .finally(() => tunnel.abort());
      let session: MeshChannel | undefined;
      async function close() {
        try {
          await session?.close();
        } finally {
          await stopTunnel();
        }
      }
      async function stopTunnel() {
        tunnel.abort();
        const timer = new AbortController();
        const confirmed = await Promise.race([
          child,
          delay(clampMs(options.teardownMs ?? 1000), false, {
            signal: timer.signal,
          }),
        ]);
        timer.abort();
        if (!confirmed) {
          const error = new Error("SSH teardown unconfirmed");
          options.onCloseError?.(error);
          throw error;
        }
      }
      const deadline = performance.now() + 1500;
      const remaining = () => deadline - performance.now();
      try {
        for (let wait = 10; remaining() > 0; wait = Math.min(100, wait * 2)) {
          signal.throwIfAborted();
          if (
            await boundedProbe(
              probe,
              "127.0.0.1",
              localPort,
              signal,
              Math.min(100, remaining()),
            )
          ) {
            signal.throwIfAborted();
            failure = "SSH session establishment failed";
            session = await connectMeshTcp(
              "127.0.0.1",
              localPort,
              signal,
              remaining(),
              open,
            );
            signal.throwIfAborted();
            return { ...session, close };
          }
          await delay(Math.min(wait, remaining()), undefined, { signal });
        }
        throw new Error("SSH readiness timeout");
      } catch {
        try {
          if (!parent.aborted) options.onStartupError?.(new Error(failure));
        } finally {
          await close();
        }
        parent.throwIfAborted();
        return;
      }
    },
  };
}
