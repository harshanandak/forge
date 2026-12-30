import { spawnCapture } from "../spawn-capture.ts";
import { forge } from "./mesh-devices.ts";
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  writeMeshTools,
  readMeshNodeConfig,
} from "../../src/assembly/mesh-config.ts";
import { pickFreePort } from "../../src/assembly/remote-connect.ts";
import pkg from "../../package.json" with { type: "json" };
import {
  node,
  devices,
  key,
  pem,
  refusesConnections,
  save,
  type Device,
} from "./mesh-devices.ts";

setDefaultTimeout(60_000);
const posix = process.platform !== "win32";
const other = "MCowBQYDK2VwAyEAGb9ECWmEzf6FQbrBZ9w7lshQhqowtrbLDFw4rXAxZuE=";
let fleet: ReturnType<typeof devices>;
let desk: Device;
let laptop: Device;
beforeEach(() => {
  fleet = devices();
  desk = fleet.device("desk");
  laptop = fleet.device("laptop");
});
afterEach(() => fleet.remove());
const settings = () => readFileSync(join(desk.root, "mesh-node.json"), "utf8");
const trust = (...extra: string[]) => [
  "mesh",
  "trust",
  "laptop",
  "--role",
  "worker",
  "--key",
  other,
  ...extra,
];

async function trustBothWays(port: number, wrongKey?: string) {
  const deskKey = await key(desk, "desk", "hub");
  const laptopKey = await key(laptop, "laptop", "worker");
  save(desk, {
    nodeId: "laptop",
    role: "worker",
    publicKeyPem: pem(laptopKey),
  });
  save(
    laptop,
    {
      nodeId: "desk",
      role: "hub",
      publicKeyPem: pem(wrongKey ?? deskKey),
      lan: { host: "127.0.0.1", port },
    },
    true,
  );
  return { deskKey, laptopKey };
}
function gone(pid: number) {
  expect(() => process.kill(pid, 0)).toThrow();
}
const answer = {
  name: "desk",
  up: true,
  forge: {
    version: pkg.version,
    commit: expect.stringMatching(/^[a-f0-9]{40}$/) as string,
    modified: expect.any(Boolean) as boolean,
  },
  load: {
    cpuPressurePct: expect.any(Number) as number,
    freeMemoryMb: expect.any(Number) as number,
    freeDiskMb: expect.any(Number) as number,
  },
};

test("mesh trust without a person at a terminal saves nothing", async () => {
  await desk.run("mesh", "key", "--name", "desk");
  const before = settings();
  expect(await desk.run(...trust())).toMatchObject({
    ok: false,
    error: { code: "APPROVAL_REQUIRED" },
  });
  expect(settings()).toBe(before);
});
test("mesh trust refuses bad input before it asks", async () => {
  expect(await desk.run(...trust())).toMatchObject({
    error: {
      message: expect.stringContaining("Name this device first") as string,
    },
  });
  const shown = await desk.run("mesh", "key", "--name", "desk");
  const { key } = shown.result as { key: string };
  const before = settings();
  for (const args of [
    trust("--ssh", "me@host", "--lan", "10.0.0.2", "--port", "1"),
    trust("--ssh", "me@host"),
    trust("--port", "4820"),
    trust("--ssh", "a b", "--port", "4820"),
    trust("--ssh", "me@host", "--port", "1", "--known-hosts", "/a b"),
    trust().with(6, key),
    trust().with(6, "abc"),
    trust().with(2, "desk"),
  ])
    expect(await desk.run(...args)).toMatchObject({
      ok: false,
      error: { code: "INPUT_INVALID" },
    });
  expect(settings()).toBe(before);
});
test.if(posix)(
  "a person trusts a device, and replacing it takes --replace",
  async () => {
    await desk.run("mesh", "key", "--name", "desk");
    const before = settings();
    let question = "";
    const refused = await desk.typed(trust(), "refuse", (output) => {
      question = output;
    });
    expect(refused).toMatchObject({ error: { code: "APPROVAL_REQUIRED" } });
    expect(question).toContain(
      "It can ask this device for its status and copy the files you offer it while this device listens.",
    );
    expect(settings()).toBe(before);
    const ssh = ["--ssh", "me@host", "--port", "4820"];
    expect(await desk.typed(trust(...ssh))).toMatchObject({
      ok: true,
      result: { name: "laptop", role: "worker", route: "ssh", saved: "added" },
    });
    const saved = settings();
    expect(JSON.parse(saved)).toMatchObject({
      enabled: true,
      transports: { ssh: { enabled: true }, lan: { enabled: false } },
      peers: [
        {
          nodeId: "laptop",
          ssh: {
            destination: "me@host",
            sshPort: 22,
            servePort: 4820,
            knownHostsFile: join(fleet.folder, "desk-home/.ssh/known_hosts"),
          },
        },
      ],
    });
    expect(await desk.run(...trust(...ssh))).toMatchObject({
      result: { saved: "unchanged" },
    });
    const moved = trust("--ssh", "me@host", "--port", "4821");
    expect(await desk.typed(moved)).toMatchObject({
      error: { code: "INPUT_CONFLICT" },
    });
    expect(settings()).toBe(saved);
    expect(await desk.typed([...moved, "--replace"])).toMatchObject({
      result: { saved: "replaced" },
    });
    expect(JSON.parse(settings())).toMatchObject({
      peers: [{ ssh: { servePort: 4821 } }],
    });
  },
);
test.if(posix)("an agent in a terminal cannot trust a device", async () => {
  await desk.run("mesh", "key", "--name", "desk");
  const before = settings();
  desk.env.CLAUDECODE = "1";
  expect(await desk.typed(trust())).toMatchObject({
    error: { code: "APPROVAL_REQUIRED" },
  });
  expect(settings()).toBe(before);
});
test.if(posix)(
  "two devices make keys, trust each other in a terminal, listen, ask and answer",
  async () => {
    const port = await pickFreePort();
    const deskKey = await key(desk, "desk", "hub");
    const laptopKey = await key(laptop, "laptop", "worker");
    const trust = ["mesh", "trust"];
    expect(
      await desk.typed([
        ...trust,
        "laptop",
        "--role",
        "worker",
        "--key",
        laptopKey,
      ]),
    ).toMatchObject({ ok: true });
    expect(
      await laptop.typed([
        ...trust,
        "desk",
        "--role",
        "hub",
        "--key",
        deskKey,
        "--lan",
        "127.0.0.1",
        "--port",
        String(port),
      ]),
    ).toMatchObject({ ok: true });
    const listener = await desk.listen("--port", String(port));
    expect(listener.port).toBe(port);
    for (let asked = 0; asked < 2; asked++) {
      const reply = await laptop.run("mesh", "status", "desk", "--json");
      expect(reply).toMatchObject({ ok: true, warnings: [] });
      expect(reply.result).toEqual(answer);
    }
    const stopped = await listener.stop();
    expect(stopped).toMatchObject({
      code: 0,
      reply: { ok: true, result: { host: "127.0.0.1", port } },
    });
    await refusesConnections(port);
    gone(listener.pid);
  },
);
test("an untrusted device gets no answer", async () => {
  const port = await pickFreePort();
  await trustBothWays(port);
  const { publicKeyPem } = readMeshNodeConfig(laptop.root).peers[0]!;
  save(desk, { nodeId: "someone-else", role: "worker", publicKeyPem });
  const listener = await desk.listen("--port", String(port));
  const reply = await laptop.run("mesh", "status", "desk");
  expect(reply).toMatchObject({
    ok: false,
    error: { code: "AUTH_FORBIDDEN" },
  });
  expect(reply.result).toBeUndefined();
  await listener.stop("SIGTERM");
});
test("a wrong key is refused with its own error", async () => {
  const port = await pickFreePort();
  const wrong = await key(fleet.device("third"), "third", "hub");
  await trustBothWays(port, wrong);
  const listener = await desk.listen("--port", String(port));
  expect(await laptop.run("mesh", "status", "desk")).toMatchObject({
    ok: false,
    error: {
      code: "PEER_IDENTITY_MISMATCH",
      message: expect.stringContaining("Nothing was asked") as string,
    },
  });
  await listener.stop("SIGTERM");
});
test("asking when nobody listens fails fast and says what was tried", async () => {
  await trustBothWays(await pickFreePort());
  const started = performance.now();
  expect(await laptop.run("mesh", "status", "desk")).toMatchObject({
    ok: false,
    error: {
      code: "TRANSPORT_UNREACHABLE",
      message: expect.stringContaining("Routes tried: LAN.") as string,
      repair: expect.stringContaining(
        "Check that desk is on and listening",
      ) as string,
    },
  });
  expect(performance.now() - started).toBeLessThan(10_000);
  expect(await laptop.run("mesh", "status", "nobody")).toMatchObject({
    error: {
      code: "INPUT_INVALID",
      message: expect.stringContaining("desk") as string,
    },
  });
});
test("a device that trusts nobody cannot ask", async () => {
  await key(desk, "desk", "hub");
  expect(await desk.run("mesh", "status", "laptop")).toMatchObject({
    ok: false,
    error: { code: "INPUT_INVALID" },
  });
});

const removeLaptop = ["mesh", "untrust", "laptop"];
test("mesh untrust leaves settings intact for an unknown name", async () => {
  await trustBothWays(4820);
  const before = settings();
  expect(await desk.run("mesh", "untrust", "missing")).toMatchObject({
    error: {
      code: "INPUT_INVALID",
      message: "No trusted device is named missing.",
    },
  });
  expect(settings()).toBe(before);
});

test.if(posix)(
  "mesh untrust needs confirmation and repeating it changes nothing",
  async () => {
    await trustBothWays(4820);
    const before = settings();
    expect(await desk.typed(removeLaptop, "refuse")).toMatchObject({
      error: { code: "APPROVAL_REQUIRED" },
    });
    expect(settings()).toBe(before);
    expect(await desk.typed(removeLaptop)).toMatchObject({
      ok: true,
      result: { name: "laptop" },
    });
    const removed = settings();
    expect(readMeshNodeConfig(desk.root).peers).toEqual([]);
    expect(await desk.typed(removeLaptop)).toMatchObject({
      error: { code: "INPUT_INVALID" },
    });
    expect(settings()).toBe(removed);
  },
);

test.if(posix)(
  "two simultaneous removals preserve unrelated trust",
  async () => {
    await trustBothWays(4820);
    for (const name of ["tablet", "phone"]) {
      const text = await key(fleet.device(name), name, "worker");
      expect(
        await desk.typed(trust().with(2, name).with(6, text)),
      ).toMatchObject({ ok: true });
    }
    const results = await Promise.all([
      desk.typed(removeLaptop),
      desk.typed(["mesh", "untrust", "tablet"]),
    ]);
    expect(results).toMatchObject([{ ok: true }, { ok: true }]);
    expect(readMeshNodeConfig(desk.root).peers.map((p) => p.nodeId)).toEqual([
      "phone",
    ]);
  },
);

test.if(posix)(
  "one listener refuses the removed key and accepts only the new key for that name",
  async () => {
    const port = await pickFreePort();
    const { deskKey } = await trustBothWays(port);
    const replacement = fleet.device("replacement");
    const replacementKey = await key(replacement, "laptop", "worker");
    save(
      replacement,
      {
        nodeId: "desk",
        role: "hub",
        publicKeyPem: pem(deskKey),
        lan: { host: "127.0.0.1", port },
      },
      true,
    );
    const listener = await desk.listen("--port", String(port));
    const ask = (device: Device) => device.run("mesh", "status", "desk");
    expect(await ask(laptop)).toMatchObject({ ok: true });
    expect(await desk.typed(removeLaptop)).toMatchObject({ ok: true });
    expect(await ask(laptop)).toMatchObject({
      error: { code: "AUTH_FORBIDDEN" },
    });
    expect(await desk.typed(trust().with(6, replacementKey))).toMatchObject({
      ok: true,
    });
    expect(await ask(replacement)).toMatchObject({ ok: true });
    expect(await ask(laptop)).toMatchObject({
      error: { code: "AUTH_FORBIDDEN" },
    });
    await listener.stop();
  },
);

test.if(posix)(
  "listing changes live and turning it off restores the old settings",
  async () => {
    const port = await pickFreePort();
    await trustBothWays(port);
    const before = settings();
    const home = join(fleet.folder, "desk-home");
    const folder = join(home, "two words");
    mkdirSync(folder, { recursive: true });
    const names = Array.from({ length: 1063 }, (_, i) => String(i));
    for (const name of names) writeFileSync(join(folder, name), "abc");
    symlinkSync("missing", join(folder, "लिंक"));
    const listener = await desk.listen("--port", String(port));
    const list = (...args: string[]) =>
      laptop.run("mesh", "list", "desk", ...args);
    const files = ["mesh", "files", "on"];
    const off = {
      error: {
        message: expect.stringContaining("turned off on that device") as string,
      },
    };
    expect(await list()).toMatchObject(off);
    expect(await desk.run(...files)).toMatchObject({
      error: { code: "APPROVAL_REQUIRED" },
    });
    expect(await desk.typed(files)).toMatchObject({ ok: true });
    expect(await list()).toMatchObject({
      result: { entries: [{ name: "two words", kind: "folder" }] },
    });
    const page = await list("~/two words");
    const entries = (page.result as { entries: { name: string }[] }).entries;
    expect(entries.map((item) => item.name)).toEqual([...names, "लिंक"].sort());
    expect(entries.at(-1)).toMatchObject({ kind: "link" });
    expect(entries[0]).toMatchObject({ kind: "file", size: 3 });
    for (const [path, message] of [
      ["two words/0", "Not a folder"],
      ["missing", "not found"],
    ] as const)
      expect(await list(path)).toMatchObject({
        error: { message: expect.stringContaining(message) as string },
      });
    expect(await laptop.run("mesh", "status", "desk")).toMatchObject({
      result: answer,
    });
    expect(await desk.typed(["mesh", "files", "off"])).toMatchObject({
      ok: true,
    });
    expect(settings()).toBe(before);
    expect(await list(folder)).toMatchObject(off);
    expect(await desk.typed(files)).toMatchObject({ ok: true });
    expect((await list(folder)).ok).toBe(true);
    expect(await desk.typed(removeLaptop)).toMatchObject({ ok: true });
    expect((await list(folder)).ok).toBe(false);
    await listener.stop();
  },
);

test("tool commands keep a paired server alive without changing the status protocol", async () => {
  const port = await pickFreePort();
  await trustBothWays(port);
  mkdirSync(join(fleet.folder, "desk-home"), { recursive: true });
  const listener = await desk.listen("--port", String(port));
  try {
    const run = (...args: string[]) => laptop.run("mesh", "tools", ...args);
    expect((await run("list", "desk")).ok).toBe(false);
    writeMeshTools(
      desk.root,
      {
        name: "fixture",
        program: node,
        args: [join(import.meta.dirname, "tool-server.fixture.ts")],
      },
      true,
    );
    expect(await run("list", "desk")).toMatchObject({
      ok: true,
      result: { tools: [{ name: "count" }, { name: "hold" }] },
    });
    for (const count of [1, 2])
      expect(
        await run("call", "desk", "count", "--arguments", '{"value":1}'),
      ).toMatchObject({ ok: true, result: { answer: { count } } });
    expect(await laptop.run("mesh", "status", "desk")).toMatchObject({
      result: answer,
    });
    expect((await desk.run("mesh", "tools", "off")).ok).toBe(true);
    expect((await run("call", "desk", "count", "--arguments", "{}")).ok).toBe(
      false,
    );
  } finally {
    await listener.stop();
  }
});

test("the CLI prints lines by default and the same overview as JSON", async () => {
  const { env } = fleet.device("empty");
  const run = (...args: string[]) =>
    spawnCapture(node, [forge, "mesh", "status", ...args], {
      env,
      cwd: fleet.folder,
      timeout: 15000,
    });
  const text = await run();
  expect(text.stdout).toContain("Next  forge mesh invite");
  const json = await run("--json");
  expect(JSON.parse(json.stdout)).toMatchObject({
    ok: true,
    result: { peers: [], home: null, next: ["forge mesh invite"] },
  });
}, 35000);
