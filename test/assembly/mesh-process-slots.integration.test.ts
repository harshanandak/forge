import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { createProcessPort } from "../../src/adapters/process/index.ts";
import {
  listenMesh,
  withPeer,
  type MeshListener,
} from "../../src/assembly/mesh-node.ts";
import { validateMeshNodeConfig } from "../../src/contract/mesh-config.ts";
import type { ProcessPort } from "../../src/ports/process.ts";
import { waitUntilGone } from "../node-fixtures/process/liveness.ts";
setDefaultTimeout(30_000);

const desk = generateKeyPairSync("ed25519");
const laptop = generateKeyPairSync("ed25519");
const pem = (key: KeyObject) =>
  key.export({ format: "pem", type: "spki" }).toString();
const { signal } = new AbortController();
const runtime = { kind: "resolved", path: process.execPath } as const;
const place = { cwd: import.meta.dirname, env: {}, maxOutputBytes: 1000 };
const stuck =
  "process.on('SIGTERM',()=>{});process.stdout.write(String(process.pid));setTimeout(()=>{},20_000)";
const real = createProcessPort({
  supervision: {
    cleanupTimeoutMs: 4000,
    pollIntervalMs: 25,
    drainTimeoutMs: 250,
    maxConcurrent: 1,
  },
});
let listener: MeshListener;
beforeAll(async () => {
  const config = validateMeshNodeConfig({
    v: 1,
    enabled: true,
    role: "hub",
    nodeId: "desk",
    peers: [
      { nodeId: "laptop", role: "worker", publicKeyPem: pem(laptop.publicKey) },
    ],
  });
  const answer = {
    privateKey: desk.privateKey,
    handle: (request: Uint8Array) => request,
  };
  listener = await listenMesh(config, answer, { port: 0 }, signal);
});
afterAll(() => listener.close());

const command = (text = "ran") =>
  real.run(runtime, ["-e", `process.stdout.write('${text}')`], {
    ...place,
    timeoutMs: 10_000,
  });
const waiting = (tunnel: boolean, cancel: AbortSignal) =>
  real.run(runtime, ["-e", "setInterval(()=>{},1000)"], {
    ...place,
    tunnel,
    timeoutMs: 20_000,
    signal: cancel,
  });
const limit = { code: "PROCESS_LIMIT_EXCEEDED" };
function overTunnel<T>(
  use: () => Promise<T>,
  kinds: readonly ("ssh" | "tailscale")[] = ["ssh"],
) {
  const helpers = new Map<string, number>();
  const runs: Promise<unknown>[] = [];
  const helper: ProcessPort = {
    ...real,
    resolve: (path) => ({ kind: "resolved", path }),
    run({ path }, _, options) {
      const running = real.run(runtime, ["-e", stuck], {
        ...options,
        env: {},
        observer: {
          push: (_stream, chunk) =>
            void helpers.set(path, Number(Buffer.from(chunk).toString())),
        },
      });
      runs.push(running);
      return running;
    },
  };
  const routes = {
    tailscale: { machine: "desk", port: listener.port },
    ssh: {
      destination: "me@desk",
      sshPort: 22,
      servePort: 1234,
      knownHostsFile: "/known",
    },
  };
  const config = validateMeshNodeConfig({
    v: 1,
    enabled: true,
    role: "worker",
    nodeId: "laptop",
    transports: Object.fromEntries(kinds.map((k) => [k, { enabled: true }])),
    peers: [
      {
        nodeId: "desk",
        role: "hub",
        publicKeyPem: pem(desk.publicKey),
        ...Object.fromEntries(kinds.map((kind) => [kind, routes[kind]])),
      },
    ],
  });
  const deps = {
    process: helper,
    env: { PATH: "fake" },
    cwd: place.cwd,
    localPort: listener.port,
    teardownMs: kinds.length > 1 ? 50 : 6000,
    probeTcp: () => Promise.resolve(true),
  };
  const self = { privateKey: laptop.privateKey };
  const result = withPeer(config, "desk", self, deps, signal, use);
  return { helpers, result, ended: () => Promise.allSettled(runs) };
}

test("a command runs while an SSH tunnel is open and the tunnel stops afterwards", async () => {
  const { helpers, result } = overTunnel(async () => {
    expect(await command()).toMatchObject({
      exitCode: 0,
      stdout: "ran",
      truncated: false,
    });
    while (!helpers.has("ssh")) await Bun.sleep(10);
    return "used";
  });
  expect(await result).toBe("used");
  expect(await waitUntilGone([...helpers.values()])).toBe(true);
});
test("a stuck Tailscale helper does not block the SSH route", async () => {
  const { result, ended } = overTunnel(
    () => Promise.resolve("used"),
    ["tailscale", "ssh"],
  );
  expect(await result).toBe("used");
  expect(await ended()).toHaveLength(2);
});
test("commands and tunnels each stay limited to one", async () => {
  const control = new AbortController();
  const held = [waiting(true, control.signal), waiting(false, control.signal)];
  try {
    await expect(waiting(true, control.signal)).rejects.toMatchObject(limit);
    await expect(command()).rejects.toMatchObject(limit);
  } finally {
    control.abort();
    await Promise.allSettled(held);
  }
  expect((await command()).stdout).toBe("ran");
});
test("a host that disables commands also disables tunnels", async () => {
  const off = createProcessPort({
    supervision: {
      cleanupTimeoutMs: 1000,
      pollIntervalMs: 25,
      drainTimeoutMs: 250,
      maxConcurrent: 0,
    },
  });
  await expect(
    off.run(runtime, ["-e", ""], { ...place, tunnel: true, timeoutMs: 5000 }),
  ).rejects.toMatchObject(limit);
});
