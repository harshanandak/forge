import { spawnCapture } from "../spawn-capture.ts";
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  watch,
  statSync,
  readdirSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  readMeshNodeConfig,
  writeMeshNodeConfig,
} from "../../src/assembly/mesh-config.ts";
import { pickFreePort } from "../../src/assembly/remote-connect.ts";
import pkg from "../../package.json" with { type: "json" };
import {
  devices,
  node,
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
      message: expect.stringContaining("no other route was tried") as string,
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

test.if(posix)(
  "mesh get accepts long requests and untrust interrupts a live copy",
  async () => {
    const port = await pickFreePort();
    await trustBothWays(port);
    expect((await desk.typed(["mesh", "files", "on"])).ok).toBe(true);
    const listener = await desk.listen("--port", String(port));
    const out = join(fleet.folder, "out");
    mkdirSync(out);
    const path = join(fleet.folder, "source");
    const long = fleet.folder + "/" + "./".repeat(600) + "source";
    const get = (name: string) =>
      laptop.run("mesh", "get", "desk", long, join(out, name));
    writeFileSync(path, "contents");
    expect((await get("first")).ok).toBe(true);
    expect(readFileSync(join(out, "first"), "utf8")).toBe("contents");
    const size = 32 * 1024 * 1024;
    writeFileSync(path, Buffer.alloc(size));
    let revokedAt = 0;
    const watcher = watch(out, (_, name) => {
      if (revokedAt || !name?.endsWith(".tmp")) return;
      const bytes = statSync(join(out, name), { throwIfNoEntry: false })?.size;
      if (!bytes || bytes >= size) return;
      revokedAt = bytes;
      writeMeshNodeConfig(desk.root, {
        ...readMeshNodeConfig(desk.root),
        peers: [],
      });
    });
    try {
      expect((await get("second")).ok).toBe(false);
      expect(revokedAt).toBeGreaterThan(0);
      expect(readdirSync(out)).toEqual(["first"]);
    } finally {
      watcher.close();
      await listener.stop();
    }
  },
  60000,
);
test("mesh put sends multiple pieces and replaces only on request", async () => {
  const port = await pickFreePort();
  await trustBothWays(port);
  const local = join(fleet.folder, "private-source");
  const remote = join(fleet.folder, "नमस्ते-" + "z".repeat(100));
  const data = Buffer.alloc(524289, 73);
  writeFileSync(local, data);
  const listener = await desk.listen("--port", String(port));
  const put = (target: string, ...flags: string[]) =>
    laptop.run("mesh", "put", "desk", local, target, ...flags);
  expect((await put(remote)).ok).toBe(false);
  writeMeshNodeConfig(desk.root, {
    ...readMeshNodeConfig(desk.root),
    files: true,
  });
  const sent = await put(remote);
  expect(sent).toMatchObject({ ok: true, result: { bytes: data.length } });
  expect(JSON.stringify(sent)).not.toContain("private-source");
  expect(JSON.stringify(sent)).not.toContain("नमस्ते");
  expect(readFileSync(remote)).toEqual(data);
  writeFileSync(local, "");
  expect(await put(remote)).toMatchObject({
    error: { message: expect.stringContaining("--replace") as string },
  });
  expect(readFileSync(remote)).toEqual(data);
  expect((await put(remote, "--replace")).ok).toBe(true);
  expect(readFileSync(remote).length).toBe(0);
  expect((await put(fleet.folder, "--replace")).ok).toBe(false);
  if (posix) {
    if (process.getuid?.() !== 0) {
      const locked = join(fleet.folder, "locked");
      mkdirSync(locked);
      chmodSync(locked, 0o500);
      try {
        expect(await put(join(locked, "denied"))).toMatchObject({
          error: {
            message: expect.stringContaining("Permission denied") as string,
          },
        });
      } finally {
        chmodSync(locked, 0o700);
      }
    }
    const link = join(fleet.folder, "link");
    symlinkSync(remote, link);
    writeFileSync(local, "through");
    expect((await put(link, "--replace")).ok).toBe(true);
    expect(readFileSync(remote, "utf8")).toBe("through");
  } else expect((await put("a:b.txt")).ok).toBe(false);
  await listener.stop();
}, 60000);

for (const fault of [
  "drop",
  "grow",
  "change",
  "off",
  "corrupt",
  "untrust",
  "interrupt",
]) {
  test(
    "mesh put over loopback during " + fault,
    async () => {
      const port = await pickFreePort();
      await trustBothWays(port);
      writeMeshNodeConfig(desk.root, {
        ...readMeshNodeConfig(desk.root),
        files: true,
      });
      const listener = await desk.listen("--port", String(port));
      const local = join(fleet.folder, "source");
      const folder = join(fleet.folder, "out");
      mkdirSync(folder);
      const remote = join(folder, "target");
      const data = Buffer.alloc(270000, 7);
      writeFileSync(local, data);
      writeFileSync(remote, "keep");
      const child = await spawnCapture(
        node,
        [
          join(import.meta.dirname, "mesh-put-client.ts"),
          laptop.root,
          desk.root,
          local,
          remote,
          fault,
        ],
        { cwd: fleet.folder, env: laptop.env, timeout: 25000 },
      );
      expect(child.status, child.stderr).toBe(0);
      if (fault === "drop") expect(child.stdout.trim()).toBe("sent");
      else {
        expect(child.stdout.trim()).not.toBe("sent");
        if (fault === "change" || fault === "grow")
          expect(child.stdout).toContain("changed");
        if (fault === "off") expect(child.stdout).toContain("turned off");
        if (fault === "corrupt") expect(child.stdout).toContain("verification");
      }
      expect(readFileSync(remote)).toEqual(
        fault === "drop" ? data : Buffer.from("keep"),
      );
      for (let i = 0; i < 100 && readdirSync(folder).length > 1; i++)
        await Bun.sleep(20);
      expect(readdirSync(folder)).toEqual(["target"]);
      await listener.stop();
      if (posix) expect(readdirSync(folder)).toEqual(["target"]);
    },
    60000,
  );
}

test("mesh copy and move operate on the listener over loopback", async () => {
  const port = await pickFreePort();
  await trustBothWays(port);
  const from = join(fleet.folder, "private-source");
  const to = join(fleet.folder, "private-target");
  writeFileSync(from, "private data");
  const listener = await desk.listen("--port", String(port));
  const run = (op: string, ...flags: string[]) =>
    laptop.run("mesh", op, "desk", from, to, ...flags);
  expect((await run("copy")).ok).toBe(false);
  writeMeshNodeConfig(desk.root, {
    ...readMeshNodeConfig(desk.root),
    files: true,
  });
  const copy = await run("copy");
  expect(copy).toMatchObject({ ok: true, result: { bytes: 12 } });
  expect(JSON.stringify(copy)).not.toContain("private");
  expect(readFileSync(to, "utf8")).toBe("private data");
  expect((await run("move")).ok).toBe(false);
  writeFileSync(from, "new");
  const ino = statSync(from).ino;
  const moved = await run("move", "--replace");
  expect(moved).toMatchObject({ ok: true, result: { bytes: 3 } });
  expect(JSON.stringify(moved)).not.toContain("private");
  expect(statSync(from, { throwIfNoEntry: false })).toBeUndefined();
  expect(statSync(to).ino).toBe(ino);
  expect(readFileSync(to, "utf8")).toBe("new");
  await listener.stop();
}, 60000);
