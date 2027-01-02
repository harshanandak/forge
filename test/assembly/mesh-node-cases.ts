import assert from "node:assert/strict";
import {
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  type KeyObject,
} from "node:crypto";
import { once } from "node:events";
import { connect as dial, createServer, Server, type Socket } from "node:net";
import { mock } from "node:test";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import {
  MESSAGE_BYTES,
  readRequest,
  writeRequest,
} from "../../src/assembly/artifact-transfer/format.ts";
import {
  createMeshExchange,
  type MeshExchangeChannel,
  type MeshLimits,
} from "../../src/assembly/mesh-exchange.ts";
import {
  deviceShare,
  listenMesh,
  peerRoutes,
  withPeer,
  type MeshNodeDeps,
} from "../../src/assembly/mesh-node.ts";
import { listenAddresses } from "../../src/assembly/mesh-listen-addresses.ts";
import { listPrefix } from "../../src/assembly/mesh-list.ts";
import {
  answerDevices,
  listenLimits,
} from "../../src/assembly/mesh-commands.ts";
import { answerByStart } from "../../src/assembly/mesh-answer.ts";
import {
  answerMeshStatus,
  askMeshStatus,
  meshStatusLimits,
} from "../../src/assembly/mesh-status.ts";
import {
  decodeStatus,
  encodeStatusRequest,
  meshStatusBytes,
  meshStatusRequest,
} from "../../src/contract/mesh-status.ts";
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
    limits?: MeshLimits;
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
    {
      port: 0,
      timeoutMs: options.timeoutMs ?? 1500,
      ...(options.limits && { limits: options.limits }),
    },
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
check(
  "a wrong key on LAN releases nothing and the next route proves its key",
  async () => {
    const listener = await listening();
    const wrong = await listening(deskSettings(), { key: stranger.privateKey });
    const { deps } = standIns(listener.port);
    const config = laptopSettings({
      lan: wrong.port,
      tailscale: listener.port,
      ssh: listener.port,
    });
    assert.equal(
      await withPeer(config, "desk", self, deps, signal, echo),
      "used",
    );
    assert.deepEqual(wrong.seen, []);
    assert(listener.seen.length);
    await Promise.all([listener.close(), wrong.close()]);
  },
);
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
  const listener = await listening(deskSettings(), { timeoutMs: 1000 });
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
const secondary = "192.0.2.1";
function withSecondaryAddress(run: (servers: Server[]) => Promise<void>) {
  return async () => {
    const servers: Server[] = [];
    const listen = Object.getOwnPropertyDescriptor(Server.prototype, "listen")
      ?.value as Server["listen"];
    const binding = mock.method(
      Server.prototype,
      "listen",
      function (this: Server, ...args: unknown[]) {
        servers.push(this);
        if (args[1] === secondary) args[1] = "::1";
        Reflect.apply(listen, this, args);
        return this;
      },
    );
    try {
      await run(servers);
    } finally {
      binding.mock.restore();
    }
  };
}
check(
  "a stranger at its limit leaves room for verified SSH clients",
  withSecondaryAddress(async () => {
    const listener = await listenMesh(
      deskSettings(),
      { privateKey: desk.privateKey, handle: (request) => request },
      { port: 0, addresses: () => Promise.resolve([secondary]) },
      signal,
    );
    const hold = async () => {
      const socket = dial({
        port: listener.port,
        host: "::1",
      });
      socket.on("error", () => undefined);
      await once(socket, "connect");
      return socket;
    };
    const held = await Promise.all(Array.from({ length: 4 }, hold));
    await gone(await hold());
    assert(held.every((socket) => !socket.closed));
    await Promise.all(
      Array.from({ length: 3 }, () =>
        withPeer(
          laptopSettings({ ssh: listener.port }),
          "desk",
          self,
          standIns(listener.port).deps,
          signal,
          echo,
        ),
      ),
    );
    await listener.close();
    await Promise.all(held.map(gone));
  }),
);
check(
  "only a selected private LAN address and this device's Tailscale IP qualify",
  async () => {
    const entry = (address: string) => ({ address, internal: false });
    const interfaces = () => ({
      Ethernet: [entry("10.1.2.3")],
      WSL: [entry("172.16.1.1")],
      Docker: [entry("172.31.0.1")],
      tailscale0: [entry("100.64.1.2")],
      Public: [entry("8.8.8.8")],
    });
    const missing = () => Promise.resolve(undefined);
    await assert.rejects(
      listenAddresses(["lan"], undefined, missing, interfaces)(),
      /Ethernet.*10.1.2.3.*WSL.*172.16.1.1.*Docker.*172.31.0.1/,
    );
    for (const ip of ["8.8.8.8", "192.168.1.55", "0.0.0.0", "::"])
      await assert.rejects(
        listenAddresses(["lan"], ip, missing, interfaces)(),
        /private IPv4/,
      );
    await assert.rejects(
      listenAddresses(["tailscale"], undefined, missing, interfaces)(),
      /Start Tailscale/,
    );
    await assert.rejects(
      listenAddresses(["lan"], undefined, missing, () => ({}))(),
      /private IPv4/,
    );
    const single = listenAddresses(["lan"], undefined, missing, () => ({
      Ethernet: [
        entry("192.168.0.1"),
        entry("::ffff:10.0.0.1"),
        entry("::"),
        entry("0.0.0.0"),
      ],
    }));
    assert.deepEqual(await single(), ["192.168.0.1"]);
    for (const ip of [
      "100.63.255.255",
      "100.128.0.1",
      "::ffff:100.64.1.2",
      "::",
      "0.0.0.0",
    ]) {
      await assert.rejects(
        listenAddresses(
          ["tailscale"],
          undefined,
          () => Promise.resolve(ip),
          () => ({ tailscale0: [entry(ip)] }),
        )(),
        /Start Tailscale/,
      );
    }
    const tail = () => Promise.resolve("100.64.1.2");
    let name = "Ethernet";
    const readTail = listenAddresses(["tailscale"], undefined, tail, () => ({
      [name]: [entry("100.64.1.2")],
    }));
    await assert.rejects(readTail(), /Start Tailscale/);
    name = "Tailscale";
    assert.deepEqual(await readTail(), ["100.64.1.2"]);
    name = "Ethernet";
    assert.deepEqual(await readTail(), []);
    name = "tailscale0";
    assert.deepEqual(await readTail(), ["100.64.1.2"]);
    const read = listenAddresses(
      ["lan", "tailscale"],
      "10.1.2.3",
      () => Promise.resolve("100.64.1.2"),
      interfaces,
    );
    assert.deepEqual(await read(), ["10.1.2.3", "100.64.1.2"]);
  },
);
check(
  "one port follows a returning address without closing loopback",
  withSecondaryAddress(async () => {
    let refresh = async () => {};
    let up = true;
    const listener = await listenMesh(
      deskSettings(),
      { privateKey: desk.privateKey, handle: unused },
      {
        port: 0,
        addresses: () => Promise.resolve(up ? [secondary] : []),
        schedule(tick) {
          refresh = tick;
          return () => {};
        },
      },
      signal,
    );
    const verify = async () => {
      const socket = dial(listener.port, "::1");
      await once(socket, "connect");
      socket.destroy();
    };
    try {
      assert.deepEqual(listener.hosts, ["127.0.0.1", secondary]);
      await verify();
      up = false;
      await refresh();
      await noListener(listener.port, "::1");
      (await silent(listener.port)).destroy();
      up = true;
      await refresh();
      await verify();
    } finally {
      await listener.close();
    }
  }),
);
check(
  "no trusted device refuses listening before network selection",
  async () => {
    await assert.rejects(
      answerDevices(tmpdir() + "/" + randomUUID(), 0, signal, unused),
      /trusts no other device/,
    );
  },
);
check(
  "the listener answers on loopback only",
  withSecondaryAddress(async (servers) => {
    const listener = await listening();
    try {
      assert.deepEqual(
        servers.map((server) => server.address()),
        [{ address: "127.0.0.1", family: "IPv4", port: listener.port }],
      );
      (await silent(listener.port)).destroy();
      await noListener(listener.port, "::1");
    } finally {
      await listener.close();
    }
  }),
);
check("a taken port is reported and leaves nothing behind", async () => {
  const listener = await listening();
  const answer = { privateKey: desk.privateKey, handle: unused };
  await assert.rejects(
    listenMesh(deskSettings(), answer, { port: listener.port }, signal),
    { code: "EADDRINUSE" },
  );
  await listener.close();
});

const load = { cpuPressurePct: 7, freeMemoryMb: 512, freeDiskMb: 1024 };
const build = { version: "0.0.18", commit: "c".repeat(40), dirty: true };
const answerStatus = () =>
  answerByStart({
    [meshStatusRequest]: answerMeshStatus("/unused", build, () =>
      Promise.resolve(load),
    ),
  });
async function refusedStatus(
  work: Promise<unknown>,
  code: string,
  words: RegExp,
  repair?: RegExp,
) {
  await assert.rejects(
    work,
    (reason: {
      error?: { code: string; message: string; repair?: string };
    }) => {
      assert.equal(reason.error?.code, code);
      assert.match(reason.error.message, words);
      if (repair) assert.match(reason.error.repair ?? "", repair);
      return true;
    },
  );
}
check("a trusted device answers with its build and load only", async () => {
  const listener = await listening(deskSettings(), { handle: answerStatus() });
  const { deps } = standIns();
  const config = laptopSettings({ lan: listener.port });
  const status = await askMeshStatus(config, "desk", self, deps, signal);
  assert.deepEqual(status, {
    forge: { version: "0.0.18", commit: "c".repeat(40), modified: true },
    load,
  });
  await listener.close();
});
check("the real load sample is accepted by the asking side", async () => {
  const listener = await listening(deskSettings(), {
    handle: answerMeshStatus(tmpdir()),
  });
  const { deps } = standIns();
  const config = laptopSettings({ lan: listener.port });
  const status = await askMeshStatus(config, "desk", self, deps, signal);
  assert.equal(status.forge.commit, null);
  assert(status.load.freeMemoryMb >= 0);
  await listener.close();
});
check("one connection gets one status answer", async () => {
  const listener = await listening(deskSettings(), { handle: answerStatus() });
  const { deps } = standIns();
  const config = laptopSettings({ lan: listener.port });
  await withPeer(config, "desk", self, deps, signal, async (channel) => {
    const first = await channel.exchange(encodeStatusRequest(), signal);
    assert.deepEqual(decodeStatus(first), {
      forge: { version: "0.0.18", commit: "c".repeat(40), modified: true },
      load,
    });
    const second = channel.exchange(encodeStatusRequest(), signal);
    await assert.rejects(second, failure);
  });
  await listener.close();
});
check("an unknown request is refused and the listener lives on", async () => {
  const listener = await listening(deskSettings(), { handle: answerStatus() });
  const { deps } = standIns();
  const config = laptopSettings({ lan: listener.port });
  for (const [request, refusal] of [
    ["forge.mesh-status/9 ", "unknown_version"],
    ["forge.mesh-run/1 {}", "unknown_kind"],
    ["forge.mesh-status/1 more", "invalid_request"],
    ["forge.mesh-status/1", "invalid_request"],
    ["__proto__/1 ", "invalid_request"],
    ["constructor/1 ", "unknown_kind"],
    ["", "invalid_request"],
  ] as const) {
    const reply = await withPeer(config, "desk", self, deps, signal, (c) =>
      c.exchange(bytes(request), signal),
    );
    assert.equal(decodeStatus(reply), refusal);
  }
  await askMeshStatus(config, "desk", self, deps, signal);
  await listener.close();
});
for (const [name, reply, code, words] of [
  ["a refusal", '{"refused":"unknown_version"}', "UNSUPPORTED", /version/],
  [
    "a failed load sample",
    '{"refused":"load_unavailable"}',
    "UNAVAILABLE",
    /load/,
  ],
  ["a malformed reply", "{}", "OUTPUT_INVALID", /cannot read/],
  [
    "an oversized reply",
    " ".repeat(2000),
    "UNAVAILABLE",
    /stopped before it answered/,
  ],
] as const)
  check(`${name} becomes a clear error`, async () => {
    const listener = await listening(deskSettings(), {
      handle: () => bytes(reply),
    });
    const { deps } = standIns();
    const config = laptopSettings({ lan: listener.port });
    const limits = { exchangeMs: 5000 };
    const asking = { ...deps, limits };
    const work = askMeshStatus(config, "desk", self, asking, signal);
    await refusedStatus(work, code, words);
    await listener.close();
  });
check("a load sample that fails is refused without its reason", async () => {
  const handle = answerMeshStatus("/unused", build, () =>
    Promise.reject(new Error("/home/secret")),
  );
  const { signal: connection } = new AbortController();
  const { publicKey } = laptop;
  const peer = { nodeId: "laptop", role: "worker", publicKey } as const;
  const reply = await handle(encodeStatusRequest(), peer, connection);
  assert.equal(Buffer.from(reply).toString(), '{"refused":"load_unavailable"}');
});
check("a device that never answers is given up on in time", async () => {
  const listener = await listening(deskSettings(), {
    handle: () => new Promise(() => undefined),
  });
  const { deps } = standIns();
  const limits = { ...meshStatusLimits, exchangeMs: 100 };
  const config = laptopSettings({ lan: listener.port });
  const work = askMeshStatus(config, "desk", self, { ...deps, limits }, signal);
  await refusedStatus(work, "UNAVAILABLE", /stopped before it answered/);
  await listener.close();
});
check("an untrusted caller is told it was not accepted", async () => {
  const listener = await listening(deskSettings(stranger.publicKey), {
    handle: answerStatus(),
  });
  const { deps } = standIns();
  const config = laptopSettings({ lan: listener.port });
  const work = askMeshStatus(config, "desk", self, deps, signal);
  await refusedStatus(
    work,
    "AUTH_FORBIDDEN",
    /did not accept this device\. It may be busy, or it may not trust this device\./,
    /^Try again shortly\. If this keeps happening, on desk, trust this device/,
  );
  assert.deepEqual(listener.seen, []);
  await listener.close();
});
check("status skips the wrong key and verifies SSH", async () => {
  const right = await listening(deskSettings(), { handle: answerStatus() });
  const wrong = await listening(deskSettings(), { key: stranger.privateKey });
  const { deps, running } = standIns(right.port);
  const config = laptopSettings({ lan: wrong.port, ssh: right.port });
  const work = askMeshStatus(config, "desk", self, deps, signal);
  await work;
  assert.deepEqual(wrong.seen, []);
  assert(right.seen.length);
  assert.equal(running(), 0);
  await Promise.all([right.close(), wrong.close()]);
});
check("nobody listening fails fast and names the routes tried", async () => {
  const { deps } = standIns();
  const port = await pickFreePort();
  const config = laptopSettings({ lan: port, tailscale: port });
  const started = performance.now();
  const work = askMeshStatus(config, "desk", self, deps, signal);
  await refusedStatus(
    work,
    "TRANSPORT_UNREACHABLE",
    /Routes tried: LAN, Tailscale\.$/,
  );
  assert(performance.now() - started < 1500);
});

for (const [name, code] of [
  ["a wrong key", "PEER_IDENTITY_MISMATCH"],
  ["a cancelled request", "UNAVAILABLE"],
] as const)
  check(`${name} also tells of a helper that did not stop`, async () => {
    const control = new AbortController();
    const listener = await listening(deskSettings(), {
      ...(name === "a wrong key" && { key: stranger.privateKey }),
      handle() {
        control.abort();
        return new Promise(() => undefined);
      },
    });
    const { deps } = standIns(listener.port);
    const stuck = () => new Promise<never>(() => undefined);
    const work = askMeshStatus(
      laptopSettings({ ssh: listener.port }),
      "desk",
      self,
      { ...deps, teardownMs: 50, process: { ...deps.process, run: stuck } },
      control.signal,
    );
    await refusedStatus(work, code, /SSH teardown unconfirmed/);
    await listener.close();
  });
for (const [name, reply, code] of [
  ["a refusal", '{"refused":"unknown_version"}', "UNSUPPORTED"],
  ["a malformed reply", "{}", "OUTPUT_INVALID"],
] as const)
  check(`${name} also tells of a helper that did not stop`, async () => {
    const listener = await listening(deskSettings(), {
      handle: () => bytes(reply),
    });
    const { deps } = standIns(listener.port);
    const stuck = () => new Promise<never>(() => undefined);
    const work = askMeshStatus(
      laptopSettings({ ssh: listener.port }),
      "desk",
      self,
      { ...deps, teardownMs: 50, process: { ...deps.process, run: stuck } },
      signal,
    );
    await refusedStatus(work, code, /helper program may still be running/);
    await listener.close();
  });
check("asking over SSH starts no other command beside the tunnel", async () => {
  const listener = await listening(deskSettings(), { handle: answerStatus() });
  const { deps } = standIns(listener.port);
  const config = laptopSettings({ ssh: listener.port });
  const started: string[] = [];
  const status = await askMeshStatus(
    config,
    "desk",
    self,
    {
      ...deps,
      process: {
        ...deps.process,
        run(binary, args, options) {
          started.push(binary.path);
          return deps.process.run(binary, args, options);
        },
      },
    },
    signal,
  );
  assert.deepEqual(status.load, load);
  assert.deepEqual(started, ["ssh"]);
  await listener.close();
});
check("each request goes to the answerer named at its start", async () => {
  const answer = answerByStart({
    "forge-artifact/1": (request) => request,
    [meshStatusRequest]: answerMeshStatus("/unused", build, () =>
      Promise.resolve(load),
    ),
  });
  const listener = await listening(deskSettings(), { handle: answer });
  const { deps } = standIns();
  const config = laptopSettings({ lan: listener.port });
  const other = "forge-artifact/1 part 1 of 2";
  await withPeer(config, "desk", self, deps, signal, async (channel) => {
    for (let part = 0; part < 2; part += 1) {
      const reply = await channel.exchange(bytes(other), signal);
      assert.equal(Buffer.from(reply).toString(), other);
    }
    const status = await channel.exchange(encodeStatusRequest(), signal);
    assert.equal(typeof decodeStatus(status), "object");
  });
  await listener.close();
});

check("file replies may be large while every request stays small", async () => {
  const longest = writeRequest(
    {
      namespace: "~".repeat(132),
      project: randomUUID(),
      digest: `sha256:${"a".repeat(64)}`,
    },
    99_999_999,
  );
  assert(readRequest(longest));
  const listener = await listening(deskSettings(), {
    limits: listenLimits,
    handle: () => Buffer.alloc(MESSAGE_BYTES),
  });
  const { deps } = standIns();
  const config = laptopSettings({ lan: listener.port });
  const ask = (request: Uint8Array) =>
    withPeer(config, "desk", self, deps, signal, (channel) =>
      channel.exchange(request, signal),
    );
  for (const request of [longest, Buffer.alloc(meshStatusBytes, 32)])
    assert.equal((await ask(request)).length, MESSAGE_BYTES);
  await assert.rejects(ask(Buffer.alloc(meshStatusBytes + 1, 32)), failure);
  const path = Array(11).fill("क".repeat(30)).join("/");
  const listing = bytes(
    listPrefix + JSON.stringify({ path, cursor: "two words" }),
  );
  assert(listing.length > meshStatusBytes);
  assert.equal((await ask(listing)).length, MESSAGE_BYTES);
  await assert.rejects(
    ask(Buffer.concat([bytes(listPrefix), Buffer.alloc(256 * 1024)])),
    failure,
  );
  assert.equal(listener.seen.length, 3);
  await listener.close();
});
check("connections that already ended take no place from their device", () => {
  const admit = deviceShare();
  for (let ended = 0; ended < 8; ended++)
    assert.throws(() => admit("laptop", AbortSignal.abort()));
  for (let live = 0; live < 8; live++)
    admit("laptop", new AbortController().signal);
  assert.throws(
    () => admit("laptop", new AbortController().signal),
    /Too many/,
  );
});
check("one device can hold at most half of the connections", async () => {
  const settings = deskSettings(laptop.publicKey, {
    peers: [
      ...deskSettings().peers,
      {
        nodeId: "phone",
        role: "worker",
        publicKeyPem: pem(stranger.publicKey),
      },
    ],
  });
  const listener = await listening(settings);
  const { deps } = standIns();
  const config = laptopSettings({ lan: listener.port });
  const release = Promise.withResolvers<void>();
  const use = async (channel: MeshExchangeChannel) => {
    await echo(channel);
    await release.promise;
  };
  const ask = (then = echo as (c: MeshExchangeChannel) => Promise<unknown>) =>
    withPeer(config, "desk", self, deps, signal, then);
  const held = Array.from({ length: 8 }, () => ask(use));
  while (listener.seen.length < 24) await delay(10);
  await assert.rejects(ask(), failure);
  const phone = { ...config, nodeId: "phone" };
  const own = { privateKey: stranger.privateKey };
  assert.equal(await withPeer(phone, "desk", own, deps, signal, echo), "used");
  release.resolve();
  await Promise.all(held);
  await delay(50);
  assert.equal(await ask(), "used");
  await listener.close();
});
check(
  "a caller that never says who it is loses its place in 5 seconds",
  async () => {
    const listener = await listening();
    const socket = await silent(listener.port);
    const channel = await createMeshExchange(socket, signal, 1500);
    await channel.prove(randomBytes(32), signal);
    const started = performance.now();
    await gone(socket);
    const waited = performance.now() - started;
    assert(waited > 4000 && waited < 7000, String(waited));
    await listener.close();
  },
);

check("removal aborts a request while the handler is waiting", async () => {
  let settings = deskSettings();
  const started = Promise.withResolvers<AbortSignal>();
  const listener = await listenMesh(
    settings,
    {
      privateKey: desk.privateKey,
      async handle(request, _, connection) {
        started.resolve(connection);
        await once(connection, "abort");
        return request;
      },
    },
    { port: 0, current: () => settings },
    signal,
  );
  try {
    const call = withPeer(
      laptopSettings({ lan: listener.port }),
      "desk",
      self,
      standIns().deps,
      signal,
      (channel) => channel.exchange(bytes("pending"), signal),
    );
    const rejected = assert.rejects(call);
    const connection = await started.promise;
    settings = deskSettings(laptop.publicKey, { peers: [] });
    await once(connection, "abort", { signal: AbortSignal.timeout(1500) });
    assert(connection.aborted);
    await rejected;
  } finally {
    await listener.close();
  }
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
