import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  listenMesh,
  withPeer,
  type MeshListener,
  type MeshNodeDeps,
} from "../../src/assembly/mesh-node.ts";
import { helperRuns, openMesh } from "../../src/assembly/node-mesh.ts";
import { validateMeshNodeConfig } from "../../src/contract/mesh-config.ts";
import { signMeshProof } from "../../src/ports/node-mesh.ts";
import type { ProcessResult } from "../../src/ports/process.ts";
setDefaultTimeout(8000);

const desk = generateKeyPairSync("ed25519");
const laptop = generateKeyPairSync("ed25519");
const stranger = generateKeyPairSync("ed25519");
const pem = (key: KeyObject) =>
  key.export({ format: "pem", type: "spki" }).toString();
type Kind = "ssh" | "tailscale";
const both: Kind[] = ["tailscale", "ssh"];
const unreachable = "TRANSPORT_UNREACHABLE";
const { signal } = new AbortController();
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
  listener = await listenMesh(
    config,
    { privateKey: desk.privateKey, handle: (request) => request },
    { port: 0 },
    signal,
  );
});
afterAll(() => listener.close());

function settings(routes: readonly Kind[], key = desk.publicKey) {
  const peer = {
    tailscale: { machine: "secret-machine", port: listener.port },
    ssh: {
      destination: "secret-user@secret-host",
      sshPort: 22,
      servePort: 1234,
      knownHostsFile: "/secret/known",
    },
  };
  return validateMeshNodeConfig({
    v: 1,
    enabled: true,
    role: "worker",
    nodeId: "laptop",
    transports: Object.fromEntries(
      routes.map((kind) => [kind, { enabled: true }]),
    ),
    peers: [
      {
        nodeId: "desk",
        role: "hub",
        publicKeyPem: pem(key),
        ...Object.fromEntries(routes.map((kind) => [kind, peer[kind]])),
      },
    ],
  });
}
const ended: ProcessResult = {
  exitCode: null,
  signal: "SIGKILL",
  stdout: "secret-output",
  stderr: "secret-output",
  timedOut: false,
  truncated: false,
  durationMs: 1,
};
type Stop = (kind: Kind) => ProcessResult | Promise<ProcessResult>;
const slow = () => delay(60, ended);
const stuck = () => new Promise<ProcessResult>(() => undefined);
function helpers(stop: Stop, ready = false) {
  const events: string[] = [];
  const reports: string[] = [];
  const started = Promise.withResolvers<void>();
  const deps: MeshNodeDeps = {
    env: { PATH: "/bin" },
    cwd: ".",
    localPort: listener.port,
    dialAddressOverride: "127.0.0.1",
    connectMs: 1500,
    teardownMs: stop === stuck ? 150 : 5000,
    onCloseError: (error) => reports.push(error.message),
    probeTcp: (host) => Promise.resolve(ready || host !== "127.0.0.1"),
    process: {
      capability: "forge.process/v1",
      resolve: (path) => ({ kind: "resolved", path }),
      async run({ path }, _, options) {
        const kind = path as Kind;
        events.push(kind + " started");
        started.resolve();
        await new Promise((resolve) =>
          options.signal?.addEventListener("abort", resolve, { once: true }),
        );
        const result = await stop(kind);
        events.push(kind + " stopped");
        return result;
      },
    },
  };
  function run(
    routes: readonly Kind[],
    cancel = signal,
    key = desk.publicKey,
    use = () => Promise.resolve("used"),
  ) {
    const self = { privateKey: laptop.privateKey };
    return withPeer(settings(routes, key), "desk", self, deps, cancel, use);
  }
  return { deps, events, reports, run, started: started.promise };
}
async function refusal(work: Promise<unknown>) {
  const reason: unknown = await work.then(
    () => undefined,
    (error: unknown) => error,
  );
  return reason as Error & { error?: { code: string } };
}

for (const kind of both) {
  test.concurrent(
    `a timed out ${kind} attempt returns after its helper stopped`,
    async () => {
      const { events, reports, run } = helpers(slow);
      expect((await refusal(run([kind]))).error?.code).toBe(unreachable);
      expect(events).toEqual([kind + " started", kind + " stopped"]);
      expect(reports).toEqual([]);
    },
  );
  test.concurrent(
    `a cancelled ${kind} attempt returns once its helper stopped, without added wait`,
    async () => {
      const { events, reports, run, started } = helpers(slow);
      const control = new AbortController();
      const work = refusal(run([kind], control.signal));
      await started;
      const from = performance.now();
      control.abort(new Error("cancelled"));
      expect((await work).message).toBe("cancelled");
      expect(performance.now() - from).toBeLessThan(2500);
      expect(events).toEqual([kind + " started", kind + " stopped"]);
      expect(reports).toEqual([]);
    },
  );
  test.concurrent(
    `a cancelled ${kind} attempt reports a stuck helper and still returns`,
    async () => {
      const { reports, run, started } = helpers(stuck);
      const control = new AbortController();
      const work = refusal(run([kind], control.signal));
      await started;
      const from = performance.now();
      control.abort(new Error("cancelled"));
      expect((await work).message).toBe("cancelled");
      expect(performance.now() - from).toBeLessThan(1000);
      expect(reports).toEqual([
        (kind === "ssh" ? "SSH" : "Tailscale") + " teardown unconfirmed",
      ]);
    },
  );
}
test.concurrent(
  "the final error and each report name only the kind of a route whose helper may still run",
  async () => {
    const { reports, run } = helpers(stuck);
    const reason = await refusal(run(both));
    expect(reason.error?.code).toBe(unreachable);
    expect(reason.message).toBe(
      "TRANSPORT_UNREACHABLE: Transport unreachable. A helper program may still be running for: tailscale, ssh-opentunnel.",
    );
    expect(reports).toEqual([
      "Tailscale teardown unconfirmed",
      "SSH teardown unconfirmed",
    ]);
  },
);
test.concurrent(
  "the next route starts after the previous helper stopped",
  async () => {
    const { events, run } = helpers(slow, true);
    expect(await run(both)).toBe("used");
    expect(events).toEqual([
      "tailscale started",
      "tailscale stopped",
      "ssh started",
      "ssh stopped",
    ]);
  },
);
test.concurrent(
  "an unconfirmed stop is reported and the next route is still used",
  async () => {
    const { deps, events, reports, run } = helpers(
      (kind) => (kind === "ssh" ? ended : stuck()),
      true,
    );
    deps.teardownMs = 150;
    expect(await run(both)).toBe("used");
    expect(events.at(-1)).toBe("ssh stopped");
    expect(reports).toEqual(["Tailscale teardown unconfirmed"]);
  },
);
test.concurrent(
  "a stuck tunnel is reported after use and keeps the result",
  async () => {
    const { reports, run } = helpers(stuck, true);
    expect(await run(["ssh"])).toBe("used");
    expect(reports).toEqual(["SSH teardown unconfirmed"]);
  },
);
test.concurrent(
  "an identity mismatch ends the attempt after the tunnel stopped",
  async () => {
    const { events, run } = helpers(slow, true);
    const reason = await refusal(run(["ssh"], signal, stranger.publicKey));
    expect(reason.error?.code).toBe("PEER_IDENTITY_MISMATCH");
    expect(events).toEqual(["ssh started", "ssh stopped"]);
  },
);
test.concurrent(
  "a stalled session close still waits for the helper to stop",
  async () => {
    let stopped = false;
    const { publicKey, privateKey } = desk;
    const channel = {
      encrypted: true,
      binding: "session",
      prove: (nonce: Uint8Array) =>
        Promise.resolve(signMeshProof(channel, "hub", privateKey, nonce)),
      close: () => new Promise<void>(() => undefined),
    };
    const route = {
      kind: "ssh-opentunnel" as const,
      probe: () => Promise.resolve(true),
      connect: () => Promise.resolve(channel),
      async stop() {
        await delay(60);
        return (stopped = true);
      },
    };
    const target = { role: "hub" as const, publicKey };
    await openMesh(target, [route], signal, () => (stopped = false), 100);
    expect(stopped).toBe(true);
  },
);
test.concurrent(
  "stopping a route cancels a helper its caller never cancelled",
  async () => {
    const { deps, events, reports } = helpers(slow);
    const route = helperRuns(deps.process, "SSH", deps);
    void route.run({ kind: "resolved", path: "ssh" }, [], {
      cwd: ".",
      env: {},
      timeoutMs: 1,
      maxOutputBytes: 1,
      signal,
    });
    expect(await route.stop()).toBe(true);
    expect(events).toEqual(["ssh started", "ssh stopped"]);
    expect(reports).toEqual([]);
  },
);
for (const [code, reported] of [
  ["SPAWN_FAILED", false],
  ["TREE_KILL_FAILED", true],
] as const)
  test.concurrent(
    `a helper that ends with ${code} is ${reported ? "" : "not "}reported`,
    async () => {
      const { deps, reports, run } = helpers(stuck);
      deps.process.run = () =>
        Promise.reject(Object.assign(new Error("secret-output"), { code }));
      const { message } = await refusal(run(both));
      expect(message.includes("may still be running")).toBe(reported);
      expect(reports.length).toBe(reported ? 2 : 0);
    },
  );
