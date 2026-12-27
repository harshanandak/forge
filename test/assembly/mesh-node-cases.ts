import assert from "node:assert/strict";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { once } from "node:events";
import { connect as dial, createServer, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import type { MeshExchangeChannel } from "../../src/assembly/mesh-exchange.ts";
import {
  listenMesh,
  peerRoutes,
  withPeer,
  type MeshNodeDeps,
} from "../../src/assembly/mesh-node.ts";
import { pickFreePort } from "../../src/assembly/remote-connect.ts";
import {
  validateMeshNodeConfig,
  type MeshNodeConfig,
} from "../../src/contract/mesh-config.ts";

const checks: { name: string; run: () => void | Promise<void> }[] = [];
function check(name: string, run: () => void | Promise<void>) {
  checks.push({ name, run });
}
const desk = generateKeyPairSync("ed25519");
const laptop = generateKeyPairSync("ed25519");
const stranger = generateKeyPairSync("ed25519");
const { signal } = new AbortController();
const self = { privateKey: laptop.privateKey };
const bytes = (text: string) => Buffer.from(text);
const failure = { message: "Mesh session failed" };
type Kind = "lan" | "tailscale" | "ssh";
type Ports = Partial<Record<Kind, number>>;
const all: Kind[] = ["lan", "tailscale", "ssh"];

async function rejectsWith(work: Promise<unknown>, code: string) {
  await assert.rejects(work, (reason: { error?: { code: string } }) => {
    assert.equal(reason.error?.code, code);
    return true;
  });
}
function pem(key: KeyObject) {
  return key.export({ format: "pem", type: "spki" }).toString();
}
function deskSettings(key = laptop.publicKey, change: object = {}) {
  return validateMeshNodeConfig({
    v: 1,
    enabled: true,
    role: "hub",
    nodeId: "desk",
    peers: [{ nodeId: "laptop", role: "worker", publicKeyPem: pem(key) }],
    ...change,
  });
}
function laptopSettings(
  { lan, tailscale, ssh }: Ports,
  enabled: readonly Kind[] = all,
) {
  return validateMeshNodeConfig({
    v: 1,
    enabled: true,
    role: "worker",
    nodeId: "laptop",
    transports: Object.fromEntries(
      enabled.map((kind) => [kind, { enabled: true }]),
    ),
    peers: [
      {
        nodeId: "desk",
        role: "hub",
        publicKeyPem: pem(desk.publicKey),
        ...(lan && { lan: { host: "127.0.0.1", port: lan } }),
        ...(tailscale && { tailscale: { machine: "desk", port: tailscale } }),
        ...(ssh && {
          ssh: {
            destination: "me@desk",
            sshPort: 22,
            servePort: ssh,
            knownHostsFile: "/known",
          },
        }),
      },
    ],
  });
}
function standIns(localPort = 1) {
  const calls: string[] = [];
  let running = 0;
  const ended = {
    exitCode: 0,
    signal: null,
    stdout: JSON.stringify({
      Peer: { a: { HostName: "desk", TailscaleIPs: ["100.64.0.1"] } },
    }),
    stderr: "",
    timedOut: false,
    truncated: false,
    durationMs: 1,
  };
  const deps: MeshNodeDeps = {
    env: { PATH: "/bin" },
    cwd: ".",
    localPort,
    dialAddressOverride: "127.0.0.1",
    probeTcp() {
      calls.push("probe");
      return Promise.resolve(true);
    },
    process: {
      capability: "forge.process/v1",
      resolve(name) {
        calls.push(name);
        return { kind: "resolved", path: name };
      },
      async run(binary, _, options) {
        if (binary.path === "tailscale") return ended;
        running += 1;
        assert(options.signal);
        await once(options.signal, "abort");
        running -= 1;
        return ended;
      },
    },
  };
  return { calls, deps, running: () => running };
}
async function listening(
  settings: MeshNodeConfig = deskSettings(),
  options: {
    handle?: Parameters<typeof listenMesh>[1]["handle"];
    key?: KeyObject;
    timeoutMs?: number;
    cancel?: AbortSignal;
  } = {},
) {
  const seen: string[] = [];
  const listener = await listenMesh(
    settings,
    {
      privateKey: options.key ?? desk.privateKey,
      handle(request, peer, over) {
        seen.push(peer.nodeId);
        return options.handle?.(request, peer, over) ?? request;
      },
    },
    { port: 0, timeoutMs: options.timeoutMs ?? 1500 },
    options.cancel ?? signal,
  );
  return { ...listener, seen };
}
async function echo(channel: MeshExchangeChannel) {
  for (const text of ["one", "", "three"]) {
    const reply = await channel.exchange(bytes(text), signal);
    assert.equal(Buffer.from(reply).toString(), text);
  }
  return "used";
}
const unused = () => Promise.reject(new Error("must not be used"));
async function silent(port: number) {
  const socket = dial(port, "127.0.0.1");
  socket.on("error", () => undefined);
  await once(socket, "connect");
  return socket;
}
async function gone(socket: Socket) {
  if (socket.closed) return;
  const closedOrReset = Promise.withResolvers<void>();
  socket.resume().once("close", () => closedOrReset.resolve());
  await closedOrReset.promise;
}
async function noListener(port: number, address = "127.0.0.1") {
  const socket = dial(port, address);
  await assert.rejects(once(socket, "connect"), { code: "ECONNREFUSED" });
}

check(
  "disabled settings, role off and an unknown peer reach nothing",
  async () => {
    let reached = 0;
    const server = createServer((socket) => {
      reached += 1;
      socket.destroy();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert(address && typeof address === "object");
    const { port } = address;
    const enabled = laptopSettings({ lan: port, tailscale: port, ssh: port });
    const cases: [MeshNodeConfig, string][] = [
      [{ ...enabled, enabled: false }, "desk"],
      [{ ...enabled, role: "off" }, "desk"],
      [enabled, "nobody"],
    ];
    for (const [config, nodeId] of cases) {
      const { calls, deps } = standIns(port);
      assert.deepEqual(peerRoutes(config, nodeId, deps), []);
      const work = withPeer(config, nodeId, self, deps, signal, unused);
      await rejectsWith(work, "INPUT_INVALID");
      assert.deepEqual(calls, []);
    }
    assert.equal(reached, 0);
    server.close();
  },
);
check("disabled settings and role off open no listener", async () => {
  const port = await pickFreePort();
  const answer = { privateKey: desk.privateKey, handle: unused };
  const settings = deskSettings();
  for (const change of [{ enabled: false }, { role: "off" as const }]) {
    const work = listenMesh(
      { ...settings, ...change },
      answer,
      { port },
      signal,
    );
    await rejectsWith(work, "INPUT_INVALID");
    await noListener(port);
  }
});
check("a transport enabled on only one side is not used", () => {
  const { deps } = standIns();
  const kinds = (config: MeshNodeConfig) =>
    peerRoutes(config, "desk", deps).map((route) => route.kind);
  const ports = { lan: 1, tailscale: 2, ssh: 3 };
  const names = {
    lan: "lan-mdns",
    tailscale: "tailscale",
    ssh: "ssh-opentunnel",
  };
  assert.deepEqual(kinds(laptopSettings(ports)), Object.values(names));
  assert.deepEqual(kinds(laptopSettings(ports, [])), []);
  assert.deepEqual(kinds(laptopSettings({})), []);
  for (const kind of all) {
    assert.deepEqual(kinds(laptopSettings(ports, [kind])), [names[kind]]);
    assert.deepEqual(kinds(laptopSettings({ [kind]: 1 })), [names[kind]]);
  }
});
for (const kind of all)
  check(`two devices exchange data over the ${kind} route`, async () => {
    const listener = await listening();
    const { deps, running } = standIns(listener.port);
    const config = laptopSettings({ [kind]: listener.port });
    const work = withPeer(config, "desk", self, deps, signal, echo);
    assert.equal(await work, "used");
    assert.deepEqual(listener.seen, ["laptop", "laptop", "laptop"]);
    assert.equal(running(), 0);
    await listener.close();
  });
check("an unreachable first route falls back to the next", async () => {
  const listener = await listening();
  const { deps } = standIns();
  const lan = await pickFreePort();
  const config = laptopSettings({ lan, tailscale: listener.port });
  const work = withPeer(config, "desk", self, deps, signal, echo);
  assert.equal(await work, "used");
  const nowhere = laptopSettings({ lan });
  await rejectsWith(
    withPeer(nowhere, "desk", self, deps, signal, unused),
    "TRANSPORT_UNREACHABLE",
  );
  await listener.close();
});
check("a wrong key on the first route stops every route", async () => {
  const listener = await listening();
  const wrong = await listening(deskSettings(), { key: stranger.privateKey });
  const { deps } = standIns(listener.port);
  const config = laptopSettings({
    lan: wrong.port,
    tailscale: listener.port,
    ssh: listener.port,
  });
  await rejectsWith(
    withPeer(config, "desk", self, deps, signal, unused),
    "PEER_IDENTITY_MISMATCH",
  );
  assert.deepEqual([...wrong.seen, ...listener.seen], []);
  await Promise.all([listener.close(), wrong.close()]);
});
check(
  "the channel closes after use succeeds, throws or is cancelled",
  async () => {
    const listener = await listening();
    const { deps } = standIns();
    const config = laptopSettings({ lan: listener.port });
    async function closedAfter(
      use: (channel: MeshExchangeChannel) => Promise<unknown>,
      cancel = signal,
      reason?: Error,
    ) {
      let kept: MeshExchangeChannel | undefined;
      const work = withPeer(config, "desk", self, deps, cancel, (channel) => {
        kept = channel;
        return use(channel);
      });
      if (reason) await assert.rejects(work, reason);
      else await work;
      assert(kept);
      await assert.rejects(kept.exchange(bytes("late"), signal), failure);
    }
    await closedAfter(echo);
    const thrown = new Error("use failed");
    await closedAfter(() => Promise.reject(thrown), signal, thrown);
    const control = new AbortController();
    const stopped = new Error("cancelled");
    await closedAfter(
      () => {
        control.abort(stopped);
        return new Promise(() => undefined);
      },
      control.signal,
      stopped,
    );
    await listener.close();
  },
);
check("an unpinned peer and a replaced key are refused", async () => {
  const settings = [
    deskSettings(laptop.publicKey, { peers: [] }),
    deskSettings(stranger.publicKey),
  ];
  for (const config of settings) {
    const listener = await listening(config);
    const { deps } = standIns();
    const caller = laptopSettings({ lan: listener.port });
    await assert.rejects(
      withPeer(caller, "desk", self, deps, signal, unused),
      failure,
    );
    assert.deepEqual(listener.seen, []);
    await listener.close();
  }
});
check(
  "the 17th connection is refused and a freed place is reused",
  async () => {
    const listener = await listening(deskSettings(), { timeoutMs: 4000 });
    const held = await Promise.all(
      Array.from({ length: 16 }, () => silent(listener.port)),
    );
    const started = performance.now();
    await gone(await silent(listener.port));
    assert(performance.now() - started < 1000);
    assert(held.every((socket) => !socket.closed));
    held[0]?.destroy();
    await delay(100);
    const { deps } = standIns(listener.port);
    const config = laptopSettings({ ssh: listener.port });
    const work = withPeer(config, "desk", self, deps, signal, echo);
    assert.equal(await work, "used");
    await listener.close();
    await Promise.all(held.map(gone));
  },
);
check("silent connections give their places back", async () => {
  const listener = await listening(deskSettings(), { timeoutMs: 200 });
  const held = await Promise.all(
    Array.from({ length: 16 }, () => silent(listener.port)),
  );
  await Promise.all(held.map(gone));
  const again = await silent(listener.port);
  await delay(50);
  assert(!again.closed);
  await gone(again);
  await listener.close();
});
for (const way of ["close", "signal"])
  check(`stopping by ${way} during an exchange is bounded`, async () => {
    const control = new AbortController();
    const entered = Promise.withResolvers<AbortSignal>();
    const listener = await listening(deskSettings(), {
      cancel: control.signal,
      handle(_, __, over) {
        entered.resolve(over);
        return new Promise(() => undefined);
      },
    });
    const { deps } = standIns();
    const config = laptopSettings({ lan: listener.port });
    const work = withPeer(config, "desk", self, deps, signal, (channel) =>
      channel.exchange(bytes("wait"), signal),
    );
    const ended = assert.rejects(work, failure);
    const over = await entered.promise;
    const idle = await silent(listener.port);
    const started = performance.now();
    if (way === "signal") control.abort();
    await listener.close();
    await listener.close();
    assert(performance.now() - started < 1000);
    assert(over.aborted);
    await Promise.all([ended, gone(idle), noListener(listener.port)]);
  });
check(
  "a stop before or while the listener starts leaves none open",
  async () => {
    const port = await pickFreePort();
    const answer = { privateKey: desk.privateKey, handle: unused };
    const stopped = { message: "stopped" };
    const aborted = AbortSignal.abort(new Error("stopped"));
    const start = (cancel: AbortSignal) =>
      listenMesh(deskSettings(), answer, { port }, cancel);
    await assert.rejects(start(aborted), stopped);
    await noListener(port);
    const control = new AbortController();
    const starting = start(control.signal);
    control.abort(new Error("stopped"));
    await assert.rejects(starting, stopped);
    await noListener(port);
  },
);
check("the listener answers on loopback only", async () => {
  const outside = Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter((entry) => !entry.internal && entry.family === "IPv4")
    .map((entry) => entry.address);
  const listener = await listening();
  await Promise.all(outside.map((ip) => noListener(listener.port, ip)));
  await listener.close();
});
check("a taken port is reported and leaves nothing behind", async () => {
  const listener = await listening();
  const answer = { privateKey: desk.privateKey, handle: unused };
  await assert.rejects(
    listenMesh(deskSettings(), answer, { port: listener.port }, signal),
    { code: "EADDRINUSE" },
  );
  await listener.close();
});

let current = "";
function failed(reason: unknown) {
  process.exitCode = 1;
  console.log(`✖ ${current}`);
  console.log(reason);
}
process.on("unhandledRejection", failed).on("warning", failed);
for (const { name, run } of checks) {
  current = name;
  const finished = new AbortController();
  const late = delay(8000, undefined, { signal: finished.signal }).then(() => {
    throw new Error("Timed out");
  });
  try {
    await Promise.race([Promise.resolve().then(run), late]);
    console.log(`✔ ${name}`);
  } catch (reason) {
    failed(reason);
  } finally {
    finished.abort();
  }
}
current = "nothing is left open";
await delay(50);
const open = process
  .getActiveResourcesInfo()
  .filter((kind) => /TCP|Timeout|Process/.test(kind));
if (open.length > 0) failed(open);
