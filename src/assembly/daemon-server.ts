import { randomBytes } from "node:crypto";
import { connect, createServer, type Server, type Socket } from "node:net";
import {
  createFrameReader,
  DAEMON_IDLE_MS,
  daemonAddressUsable,
  daemonDeviceRoot,
  daemonEndpoint,
  daemonProof,
  encodeFrame,
  parseCliRequest,
  parseHello,
  provenBy,
  type DaemonCliRequest,
  type DaemonReply,
} from "./daemon-protocol.ts";
import {
  publishDaemonKey,
  removeDaemonKey,
  removeStaleSocket,
} from "./daemon-files.ts";
import { createForgeEngine, type ForgeEngine } from "./engine.ts";
import { openPrivateDeviceRoot } from "./state.ts";

export interface DaemonServer {
  close(): Promise<void>;
}

export interface DaemonServerOptions {
  readonly address: string;
  readonly key: Buffer;
  readonly engine: Pick<ForgeEngine, "run">;
  readonly onIdle: () => void;
  readonly idleMs?: number;
}

function listen(server: Server, address: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(address, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

function answers(address: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(address);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
}

async function bind(server: Server, address: string): Promise<void> {
  try {
    await listen(server, address);
  } catch (error) {
    if (
      process.platform === "win32" ||
      (error as NodeJS.ErrnoException).code !== "EADDRINUSE" ||
      (await answers(address))
    )
      throw error;
    removeStaleSocket(address);
    await listen(server, address);
  }
}

function converse(
  socket: Socket,
  key: Buffer,
  serve: (request: DaemonCliRequest) => Promise<DaemonReply>,
): void {
  const read = createFrameReader();
  const nonce = randomBytes(16).toString("hex");
  let greeted = false;
  let answered = false;
  socket.on("error", () => undefined);
  socket.on("data", (chunk: Buffer) => {
    let frames: unknown[];
    try {
      frames = read(chunk);
    } catch {
      socket.destroy();
      return;
    }
    for (const frame of frames) {
      if (answered) return;
      if (!greeted) {
        const hello = parseHello(frame);
        if (hello === undefined) return void socket.destroy();
        greeted = true;
        socket.write(
          encodeFrame({
            v: 1,
            kind: "challenge",
            nonce,
            proof: daemonProof(key, "server", hello.nonce),
          }),
        );
        continue;
      }
      const request = parseCliRequest(frame);
      if (
        request === undefined ||
        !provenBy(key, "client", nonce, request.proof)
      )
        return void socket.destroy();
      answered = true;
      const { argv, cwd, env } = request;
      void serve({ v: 1, kind: "cli", argv, cwd, env }).then((reply) => {
        if (!socket.destroyed) socket.end(encodeFrame(reply));
      });
    }
  });
}

export async function startDaemonServer(
  options: DaemonServerOptions,
): Promise<DaemonServer> {
  const idleMs = options.idleMs ?? DAEMON_IDLE_MS;
  let active = 0;
  let idle: NodeJS.Timeout | undefined;
  const rearm = (): void => {
    clearTimeout(idle);
    if (active === 0) idle = setTimeout(options.onIdle, idleMs);
  };
  const server = createServer((socket) =>
    converse(socket, options.key, ({ argv, cwd, env }) => {
      active += 1;
      clearTimeout(idle);
      return options.engine.run({ argv, cwd, env }).finally(() => {
        active -= 1;
        rearm();
      });
    }),
  );
  await bind(server, options.address);
  rearm();
  return {
    close: () =>
      new Promise<void>((resolve) => {
        clearTimeout(idle);
        server.close(() => resolve());
      }),
  };
}

export async function runDaemon(
  env: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const deviceRoot = daemonDeviceRoot(env);
  const { address, keyPath } = daemonEndpoint(deviceRoot);
  if (!daemonAddressUsable(address)) return;
  const device = openPrivateDeviceRoot(deviceRoot);
  const key = randomBytes(32);
  const engine = createForgeEngine();
  let server: DaemonServer | undefined;
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    if (server !== undefined) removeDaemonKey(keyPath);
    void Promise.allSettled([server?.close(), engine.close()]).finally(() => {
      device.close();
      process.exit(0);
    });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    server = await startDaemonServer({ address, key, engine, onIdle: stop });
    publishDaemonKey(keyPath, key);
  } catch {
    stop();
  }
}
