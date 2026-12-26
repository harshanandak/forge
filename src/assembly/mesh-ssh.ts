import { sshTunnelArgs } from "./remote-connect.ts";
import {
  priorities,
  type MeshChannel,
  type TransportAdapter,
} from "../ports/node-mesh.ts";
import type { ProcessPort } from "../ports/process.ts";

export interface MeshSshOptions<C extends MeshChannel> {
  enabled?: boolean;
  process: ProcessPort;
  env: Readonly<Record<string, string>>;
  cwd: string;
  destination: string;
  sshPort: number;
  localPort: number;
  servePort: number;
  open(origin: string, signal: AbortSignal): Promise<C | undefined>;
}

export function meshSsh<C extends MeshChannel>(
  options: MeshSshOptions<C>,
): TransportAdapter<MeshChannel & { readonly connection: C }> | undefined {
  const {
    enabled,
    process,
    env,
    cwd,
    destination,
    sshPort,
    localPort,
    servePort,
  } = options;
  if (
    enabled !== true ||
    !/^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(
      destination,
    )
  )
    return undefined;
  const args = [
    "-o",
    "StrictHostKeyChecking=yes",
    ...sshTunnelArgs(destination, sshPort, localPort, servePort),
  ];
  return {
    kind: "ssh-opentunnel",
    priority: priorities["ssh-opentunnel"],
    probe: () =>
      Promise.resolve(process.resolve("ssh", env).kind === "resolved"),
    async connect(_, signal) {
      signal.throwIfAborted();
      const executable = process.resolve("ssh", env);
      if (executable.kind !== "resolved") return undefined;
      const tunnel = new AbortController();
      const stop = () => tunnel.abort();
      signal.addEventListener("abort", stop, { once: true });
      let retained = false;
      try {
        void process
          .run(executable, args, {
            cwd,
            env,
            signal: tunnel.signal,
            timeoutMs: 2147483647,
            maxOutputBytes: 65536,
          })
          .then(stop, stop);
        const channel = await options.open(
          `http://127.0.0.1:${localPort}`,
          tunnel.signal,
        );
        if (!channel) return undefined;
        if (tunnel.signal.aborted) {
          channel.close();
          return undefined;
        }
        retained = true;
        return {
          connection: channel,
          encrypted: channel.encrypted,
          binding: channel.binding,
          prove: (challenge, proofSignal) =>
            channel.prove(
              challenge,
              AbortSignal.any([proofSignal, tunnel.signal]),
            ),
          close() {
            try {
              channel.close();
            } finally {
              stop();
            }
          },
        };
      } finally {
        signal.removeEventListener("abort", stop);
        if (!retained) stop();
      }
    },
  };
}
