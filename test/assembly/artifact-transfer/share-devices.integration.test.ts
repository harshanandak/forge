import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { ARTIFACT_BYTES } from "../../../src/assembly/artifact-transfer/format.ts";
import { pickFreePort } from "../../../src/assembly/remote-connect.ts";
import { writeOwnerPolicy } from "../../fixtures/owner-approval.mjs";
import { spawnCapture } from "../../spawn-capture.ts";
import {
  devices,
  forge,
  key,
  node,
  pem,
  refusesConnections,
  save,
  type Device,
} from "../mesh-devices.ts";

setDefaultTimeout(120_000);
const posix = process.platform !== "win32";
const block = resolve(import.meta.dirname, "../../fixtures/share-block");
const effects = [
  "artifact-store:read",
  "artifact-store:write",
  "files:read",
  "files:write",
  "external:share-artifacts-with-devices",
  "external:fetch-artifacts-from-devices",
];
const notOffered = "The other device does not offer this artifact";
let fleet: ReturnType<typeof devices>;
let desk: Awaited<ReturnType<typeof installed>>;
let laptop: typeof desk;
let port: number;

async function installed(name: string, role: string, id: string) {
  const project = join(fleet.folder, `${name}-project`);
  fs.mkdirSync(join(project, ".forge"), { recursive: true });
  execFileSync("git", ["init", "-q", project]);
  fs.writeFileSync(
    join(project, ".forge/project.json"),
    JSON.stringify({ schema: 1, id }),
  );
  fs.cpSync(block, join(project, "share"), { recursive: true });
  const device = fleet.device(name, project);
  const publicKey = await key(device, name, role);
  writeOwnerPolicy(device.root);
  const ask = (op: string, input: object) =>
    device.run(...op.split("."), "--input", JSON.stringify(input));
  const ok = async (op: string, input: object) => {
    const reply = await ask(op, input);
    if (!reply.ok) throw new Error(JSON.stringify(reply));
    return reply.result as Record<string, unknown>;
  };
  const { digest } = await ok("block.check", { path: "./share" });
  await ok("block.add", { path: "./share" });
  await ok("block.admit", { digest });
  await ok("config.grant", { digest, effects });
  const stored = () =>
    fs
      .readdirSync(device.root)
      .filter((folder) => folder.startsWith("artifact-store-"))
      .flatMap((folder) => fs.readdirSync(join(device.root, folder)));
  return { ...device, project, publicKey, ask, ok, stored };
}
const asPeer = (nodeId: string, role: string, publicKey: string) => ({
  nodeId,
  role,
  publicKeyPem: pem(publicKey),
});
function reach(device: Device, to: number) {
  const lan = { host: "127.0.0.1", port: to };
  save(device, { ...asPeer("desk", "hub", desk.publicKey), lan }, true);
}
async function put(bytes: Uint8Array) {
  const name = `${randomUUID()}.bin`;
  fs.writeFileSync(join(desk.project, name), bytes);
  const stored = { key: randomUUID(), path: name };
  const { digest } = await desk.ok("share.put", stored);
  return { key: stored.key, digest: String(digest), device: "laptop" };
}
async function refused(digest: string, message: string, code = "UNAVAILABLE") {
  expect(await laptop.ask("share.fetch", { digest })).toMatchObject({
    ok: false,
    error: { code, message: expect.stringContaining(message) as string },
  });
  expect(laptop.stored()).toEqual([]);
}
async function sameBytes(key: unknown, digest: string, bytes: Uint8Array) {
  await laptop.ok("share.get", { key, digest, path: "copy.bin" });
  const copy = fs.readFileSync(join(laptop.project, "copy.bin"));
  expect(copy.equals(bytes)).toBe(true);
}

beforeEach(async () => {
  fleet = devices();
  const id = randomUUID();
  desk = await installed("desk", "hub", id);
  laptop = await installed("laptop", "worker", id);
  port = await pickFreePort();
  save(desk, asPeer("laptop", "worker", laptop.publicKey));
  reach(laptop, port);
});
afterEach(() => fleet.remove());

test("an offered file arrives with the same bytes, and every other request is refused", async () => {
  const bytes = randomBytes(3_000_000);
  const listener = await desk.listen("--port", String(port));
  const file = await put(bytes);
  await refused(file.digest, notOffered);
  await refused(`sha256:${"a".repeat(64)}`, notOffered);

  await desk.ok("share.offer", file);
  const fetched = await laptop.ok("share.fetch", { digest: file.digest });
  expect(fetched).toMatchObject({ digest: file.digest, size: bytes.length });
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(
    file.digest.slice("sha256:".length),
  );
  await sameBytes(fetched.key, file.digest, bytes);
  expect(await laptop.run("mesh", "status", "desk")).toMatchObject({
    ok: true,
  });
  for (const folder of fs.readdirSync(laptop.root))
    if (folder.startsWith("artifact-store-"))
      fs.rmSync(join(laptop.root, folder), { recursive: true });

  await desk.ok("share.withdraw", { digest: file.digest });
  await refused(file.digest, notOffered);

  await desk.ok("share.offer", file);
  if (posix)
    expect(await desk.typed(["mesh", "untrust", "laptop"])).toMatchObject({
      ok: true,
    });
  else save(desk, asPeer("phone", "worker", desk.publicKey));
  await refused(
    file.digest,
    "desk did not accept this device. It may be busy, or it may not trust this device.",
    "AUTH_FORBIDDEN",
  );

  save(desk, asPeer("laptop", "worker", laptop.publicKey));
  const stopped = await listener.stop();
  if (posix) expect(stopped).toMatchObject({ code: 0, reply: { ok: true } });
  expect(() => process.kill(listener.pid, 0)).toThrow();
  await refusesConnections(port);
  await refused(
    file.digest,
    "desk could not be reached",
    "TRANSPORT_UNREACHABLE",
  );
});

test("a device that was never trusted gets nothing", async () => {
  const file = await put(Buffer.from("plain words"));
  await desk.ok("share.offer", file);
  const stranger = await key(fleet.device("stranger"), "stranger", "worker");
  save(desk, asPeer("stranger", "worker", stranger));
  const listener = await desk.listen("--port", String(port));
  await refused(
    file.digest,
    "desk did not accept this device. It may be busy, or it may not trust this device.",
    "AUTH_FORBIDDEN",
  );
  await listener.stop();
});

async function pausedHalfway(to: number, act: () => Promise<unknown>) {
  const sockets = new Set<Socket>();
  const wire: Server = createServer((near) => {
    const far = connect(to, "127.0.0.1");
    let passed = 0;
    for (const [from, other] of [
      [near, far],
      [far, near],
    ] as const) {
      sockets.add(from);
      from.on("error", () => undefined);
      from.on("close", () => other.destroy());
    }
    near.on("data", (data) => far.write(data));
    far.on("data", (data) => {
      const before = passed;
      passed += data.length;
      near.write(data);
      if (before >= ARTIFACT_BYTES / 2 || passed < ARTIFACT_BYTES / 2) return;
      far.pause();
      void act().finally(() => far.resume());
    });
  });
  wire.listen(0, "127.0.0.1");
  await once(wire, "listening");
  const { port: through } = wire.address() as { port: number };
  return {
    through,
    close() {
      for (const socket of sockets) socket.destroy();
      wire.close();
    },
  };
}

test("stopping the listener during a download ends its process and leaves nothing on the other device", async () => {
  const file = await put(randomBytes(ARTIFACT_BYTES));
  await desk.ok("share.offer", file);
  const listener = await desk.listen("--port", String(port));
  let stopping: ReturnType<typeof listener.stop> | undefined;
  const wire = await pausedHalfway(port, () => (stopping = listener.stop()));
  try {
    reach(laptop, wire.through);
    await refused(file.digest, "The connection to the other device was lost");
    const stopped = await stopping;
    if (posix) expect(stopped).toMatchObject({ code: 0 });
    expect(stopped).toBeDefined();
    expect(() => process.kill(listener.pid, 0)).toThrow();
  } finally {
    wire.close();
  }
});

test("a listener that fails to start or stops gives back its files and can start again", async () => {
  const bytes = Buffer.from("plain words");
  const file = await put(bytes);
  await desk.ok("share.offer", file);
  const fixture = resolve(
    import.meta.dirname,
    "../../node-fixtures/answer-devices.ts",
  );
  const child = spawn(node, [fixture, desk.root], {
    env: desk.env,
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });
  try {
    const lines = createInterface({ input: child.stdout })[
      Symbol.asyncIterator
    ]();
    const next = async () =>
      JSON.parse(String((await lines.next()).value)) as {
        code: string;
        port: number;
        open: number | null;
      };
    const started = await next();
    expect(started.code).toBe("EADDRINUSE");
    reach(laptop, started.port);
    const { key } = await laptop.ok("share.fetch", { digest: file.digest });
    await sameBytes(key, file.digest, bytes);
    child.stdin.write("stop\n");
    expect((await next()).open).toBe(process.platform === "linux" ? 0 : null);
    const [code] = (await once(child, "exit")) as [number | null];
    expect(code).toBe(0);
  } finally {
    child.kill("SIGKILL");
  }
});

test("an agent's MCP server fetches for the project its client names", async () => {
  const bytes = Buffer.from("plain words");
  const file = await put(bytes);
  await desk.ok("share.offer", file);
  const listener = await desk.listen("--port", String(port));
  fs.appendFileSync(
    join(laptop.project, ".forge/config.yaml"),
    "mcp:\n  expose: [share]\n",
  );
  const child = spawn(node, [forge, "--mcp"], {
    cwd: fleet.folder,
    env: laptop.env,
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });
  const send = (message: object) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  try {
    send({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: { roots: {} },
        clientInfo: { name: "share", version: "1.0.0" },
      },
    });
    let answer: unknown;
    for await (const line of createInterface({ input: child.stdout })) {
      const frame = JSON.parse(line) as { id?: number; method?: string };
      if (frame.method === "roots/list")
        send({
          id: frame.id,
          result: { roots: [{ uri: pathToFileURL(laptop.project).href }] },
        });
      else if (frame.id === 1) {
        send({ method: "notifications/initialized" });
        send({
          id: 2,
          method: "tools/call",
          params: { name: "share_fetch", arguments: { digest: file.digest } },
        });
      } else if (frame.id === 2) {
        answer = frame;
        break;
      }
    }
    expect(answer).toMatchObject({
      result: {
        structuredContent: { ok: true, result: { digest: file.digest } },
      },
    });
    const [key] = laptop.stored();
    await sameBytes(key, file.digest, bytes);
  } finally {
    child.kill("SIGKILL");
    await listener.stop();
  }
});

test("only a fetch loads the code that connects devices", async () => {
  const hook = `import { registerHooks } from "node:module";
    registerHooks({ load(url, context, next) {
      if (/mesh-(commands|node|exchange|ssh)\\.js/.test(url)) console.error(url);
      return next(url, context);
    } });`;
  const watched = `data:text/javascript,${encodeURIComponent(hook)}`;
  fs.writeFileSync(join(laptop.project, "a.txt"), "plain words");
  const loaded = async (op: string, input: object) => {
    const words = [...op.split("."), "--input", JSON.stringify(input)];
    const child = await spawnCapture(
      node,
      ["--import", watched, forge, ...words],
      { cwd: laptop.project, env: laptop.env, timeout: 20_000 },
    );
    expect(child.stdout).toContain('"ok"');
    return child.stderr;
  };
  const own = { key: randomUUID(), path: "a.txt" };
  expect(await loaded("share.put", own)).not.toContain("mesh-");
  const digest = `sha256:${"a".repeat(64)}`;
  expect(await loaded("share.fetch", { digest })).toContain("mesh-commands.js");
});
