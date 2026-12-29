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
  entryIdentity,
  errorCode,
  removePrivateTextIf,
  removeSameEntry,
  writePrivateTextAtomic,
} from "../adapters/fs/durable-io.ts";
import { createForgeEngine, type ForgeEngine } from "./engine.ts";
import { clearDaemonLaunchMarker } from "./daemon-files.ts";
import { openPrivateDeviceRoot } from "./state.ts";

import { MissingDeviceRoot } from "../adapters/store-sqlite/index.ts";
import { UnsafeDeviceAncestor } from "../adapters/store-sqlite/windows-device-path.ts";
import { NonPrivateDeviceFolder } from "../adapters/store-sqlite/private-files.ts";

export function daemonStartFailure(error: unknown): string {
  if (error instanceof MissingDeviceRoot)
    return `The device folder is missing. Let Forge create it by saving a note, then start the daemon. In PowerShell or sh, run: echo '{"text":"Device initialized","level":"device"}' | forge memory add --input -`;
  if (error instanceof UnsafeDeviceAncestor)
    return error.description() + "; " + error.remedy;
  if (error instanceof NonPrivateDeviceFolder)
    return "The device folder does not have a private access list. Choose a new folder under your user folder and let Forge create it with a device write before starting the daemon.";
  return "Check that the Forge device folder exists and is private to your account.";
}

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
      (error as NodeJS.ErrnoException).code !== "EADDRINUSE"
    )
      throw error;
    const stale = entryIdentity(address);
    if (
      stale === undefined ||
      (await answers(address)) ||
      !removeSameEntry(address, stale)
    )
      throw error;
    await listen(server, address);
  }
}

function converse(
  socket: Socket,
  key: Buffer,
  serve: (request: DaemonCliRequest) => Promise<DaemonReply>,
  admits: () => boolean,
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
      if (!admits()) return void socket.destroy();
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
  let closing = false;
  const rearm = (): void => {
    clearTimeout(idle);
    if (active === 0 && !closing) idle = setTimeout(options.onIdle, idleMs);
  };
  const sockets = new Set<Socket>();
  const busy = new Set<Socket>();
  const server = createServer((socket) => {
    if (closing) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
      busy.delete(socket);
    });
    converse(
      socket,
      options.key,
      ({ argv, cwd, env }) => {
        active += 1;
        busy.add(socket);
        clearTimeout(idle);
        const controller = new AbortController();
        const cancel = () => controller.abort();
        socket.once("close", cancel);
        return options.engine
          .run({ argv, cwd, env, signal: controller.signal })
          .finally(() => {
            socket.off("close", cancel);
            active -= 1;
            busy.delete(socket);
            rearm();
          });
      },
      () => !closing,
    );
  });
  await bind(server, options.address);
  rearm();
  return {
    close: () =>
      new Promise<void>((resolve) => {
        closing = true;
        clearTimeout(idle);
        server.close(() => resolve());
        for (const socket of sockets) if (!busy.has(socket)) socket.destroy();
      }),
  };
}

export function publishDaemonKey(path: string, key: Buffer): void {
  writePrivateTextAtomic(path, key.toString("hex"));
}

function removeDaemonKey(path: string, key: Buffer): void {
  try {
    removePrivateTextIf(path, key.toString("hex"));
  } catch {
    return;
  }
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
  const release = async (): Promise<void> => {
    stopping = true;
    if (server !== undefined) removeDaemonKey(keyPath, key);
    await Promise.allSettled([server?.close(), engine.close()]);
    device.close();
  };
  const stop = (): void => {
    if (stopping) return;
    void release().finally(() => process.exit(0));
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    server = await startDaemonServer({ address, key, engine, onIdle: stop });
    publishDaemonKey(keyPath, key);
    clearDaemonLaunchMarker(keyPath);
  } catch (error) {
    if (stopping) return;
    if (errorCode(error) === "EADDRINUSE") return stop();
    await release();
    throw error;
  }
}
