import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AGENT_MARKERS } from "../../src/assembly/identity.ts";
import {
  readMeshNodeConfig,
  writeMeshNodeConfig,
} from "../../src/assembly/mesh-config.ts";
import type { ResultEnvelope } from "../../src/generated/types.ts";
import { spawnCapture } from "../spawn-capture.ts";

export {
  appendFileSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  truncateSync,
  writeFileSync,
  utimesSync,
} from "node:fs";

export const forge: string = resolve(
  import.meta.dirname,
  "../../dist/bin/forge.js",
);
export const node: string =
  typeof Bun === "undefined" ? process.execPath : Bun.which("node")!;
const signalsCanBeHandled = process.platform !== "win32";
export interface Listener {
  readonly port: number;
  readonly pid: number;
  stop(signal?: "SIGINT" | "SIGTERM" | "SIGHUP"): Promise<{
    code: number | null;
    reply?: ResultEnvelope;
  }>;
}
export interface Device {
  readonly root: string;
  readonly env: Record<string, string>;
  run(...args: string[]): Promise<ResultEnvelope>;
  listen(...args: string[]): Promise<Listener>;
  typed(
    args: string[],
    answer?: "confirm" | "refuse",
    seen?: (output: string) => void,
  ): Promise<ResultEnvelope>;
}
function reply(text: string): ResultEnvelope {
  const start = text.indexOf('{"ok"');
  if (start < 0) throw new Error(`No result in: ${text}`);
  return JSON.parse(text.slice(start)) as ResultEnvelope;
}
export function devices(): {
  folder: string;
  device(name: string, cwd?: string): Device;
  remove(): void;
} {
  const folder = mkdtempSync(join(tmpdir(), "forge-mesh-devices-"));
  const listeners = new Set<ChildProcess>();
  function device(name: string, cwd = folder): Device {
    const root = join(folder, name);
    const env = Object.fromEntries(
      Object.entries({
        ...process.env,
        HOME: join(folder, `${name}-home`),
        USERPROFILE: join(folder, `${name}-home`),
        FORGE_DEVICE_ROOT: root,
        FORGE_DAEMON: "0",
      }).filter(
        (entry): entry is [string, string] =>
          entry[1] !== undefined &&
          ![...AGENT_MARKERS, "FORGE_HARNESS"].includes(entry[0]),
      ),
    );
    return {
      root,
      env,
      async run(...args) {
        const child = await spawnCapture(node, [forge, ...args], {
          cwd,
          env,
          timeout: 20_000,
        });
        return reply(child.stdout);
      },
      async listen(...args) {
        const child = spawn(node, [forge, "mesh", "listen", ...args], {
          cwd,
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        listeners.add(child);
        let stdout = "";
        let stderr = "";
        const exited = once(child, "close") as Promise<[number | null]>;
        child.stdout.on("data", (data: Buffer) => (stdout += data.toString()));
        const port = await new Promise<number>((found, failed) => {
          child.stderr.on("data", (data: Buffer) => {
            stderr += data.toString();
            const shown = /127\.0\.0\.1 port (\d+)/.exec(stderr)?.[1];
            if (shown) found(Number(shown));
          });
          void exited.then(() => failed(new Error(stdout + stderr)));
        });
        return {
          port,
          pid: child.pid!,
          async stop(signal = "SIGINT") {
            child.kill(signal);
            const [code] = await exited;
            listeners.delete(child);
            return {
              code,
              ...(signalsCanBeHandled && { reply: reply(stdout) }),
            };
          },
        };
      },
      async typed(args, answer = "confirm", seen) {
        let output = "";
        let answered = false;
        const decoder = new TextDecoder();
        const child = Bun.spawn([node, forge, ...args, "--json"], {
          cwd,
          env,
          terminal: {
            cols: 4000,
            data(terminal, data) {
              output += decoder.decode(data, { stream: true });
              const asked = /type "(confirm [a-z.]+ [a-f0-9]+)"/.exec(output);
              if (!asked?.[1] || answered) return;
              answered = true;
              terminal.write(`${answer === "confirm" ? asked[1] : "no"}\r`);
            },
          },
        });
        await child.exited;
        const whole = /\{"ok".*\}\s*$/s;
        for (let tries = 0; tries < 50 && !whole.test(output); tries++)
          await Bun.sleep(20);
        child.terminal?.close();
        seen?.(output);
        return reply(output);
      },
    };
  }
  function remove() {
    for (const child of listeners) child.kill("SIGKILL");
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  }
  return { folder, device, remove };
}
export async function key(device: Device, name: string, role: string) {
  const shown = await device.run("mesh", "key", "--name", name, "--role", role);
  return (shown.result as { key: string }).key;
}
export const pem = (text: string) =>
  `-----BEGIN PUBLIC KEY-----\n${text}\n-----END PUBLIC KEY-----`;
export function save(device: Device, peer: object, lan = false) {
  writeMeshNodeConfig(device.root, {
    ...readMeshNodeConfig(device.root),
    enabled: true,
    transports: { lan: { enabled: lan } },
    peers: [peer],
  });
}
export async function refusesConnections(port: number) {
  const socket = connect(port, "127.0.0.1");
  const failed = once(socket, "error") as Promise<[NodeJS.ErrnoException]>;
  const connected = once(socket, "connect").then(() => [undefined] as const);
  const [error] = await Promise.race([failed, connected]);
  socket.destroy();
  if (error?.code !== "ECONNREFUSED") throw new Error(`Port ${port} is open`);
}
