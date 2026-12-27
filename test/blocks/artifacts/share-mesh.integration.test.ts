import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ARTIFACT_BYTES } from "../../../src/assembly/artifact-transfer/format.ts";
import { writeMeshNodeConfig } from "../../../src/assembly/mesh-config.ts";
import { meshIdentity } from "../../../src/assembly/mesh-identity.ts";
import type { ResultEnvelope } from "../../../src/generated/types.ts";
import { spawnCapture } from "../../spawn-capture.ts";
import { installedDevice, printed, type Shared } from "./share-device.ts";

setDefaultTimeout(90_000);
const forge = resolve(import.meta.dirname, "../../../dist/bin/forge.js");
const fixture = (name: string) =>
  resolve(import.meta.dirname, "../../node-fixtures", name);
const node = Bun.which("node")!;
const notOffered = "The other device does not offer this artifact";
const MIDDLE = ARTIFACT_BYTES / 2;
const LONGER_THAN_A_STATUS_LIMIT_MS = 6000;

let base: string;
let desk: Awaited<ReturnType<typeof installedDevice>>;
let laptop: typeof desk;
let peers: { nodeId: string; role: string; publicKeyPem: string }[];
let listener: ChildProcess;
let wire: Server;
let sockets: Set<Socket>;
let onMiddle: (() => unknown) | undefined;

async function startWire(to: number) {
  sockets = new Set();
  wire = createServer((near) => {
    const far = connect(to, "127.0.0.1");
    let passed = 0;
    for (const [from, other] of [
      [near, far],
      [far, near],
    ] as const) {
      sockets.add(from);
      from.on("error", () => undefined);
      from.on("close", () => other.destroy());
      from.on("end", () => other.end());
    }
    near.on("data", (data) => far.write(data));
    far.on("data", (data) => {
      passed += data.length;
      near.write(data);
      if (passed < MIDDLE || !onMiddle) return;
      const act = onMiddle;
      onMiddle = undefined;
      far.pause();
      void Promise.resolve(act()).finally(() => far.resume());
    });
  });
  wire.listen(0, "127.0.0.1");
  await once(wire, "listening");
  const address = wire.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return address.port;
}
const settings = (role: string, nodeId: string, trusted: object[]) => ({
  v: 1,
  enabled: true,
  role,
  nodeId,
  transports: { lan: { enabled: true } },
  peers: trusted,
});

beforeEach(async () => {
  base = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "over-mesh-")));
  const id = randomUUID();
  desk = await installedDevice(join(base, "desk"), id);
  laptop = await installedDevice(join(base, "laptop"), id);
  const pem = async (root: string) =>
    (await meshIdentity(root).acquire()).publicKeyPem();
  const deskKey = await pem(desk.deviceRoot);
  peers = [
    {
      nodeId: "laptop",
      role: "worker",
      publicKeyPem: await pem(laptop.deviceRoot),
    },
    {
      nodeId: "phone",
      role: "worker",
      publicKeyPem: await pem(join(base, "phone")),
    },
  ];
  writeMeshNodeConfig(desk.deviceRoot, settings("hub", "desk", peers));
  listener = spawn(node, [fixture("answer-devices.ts"), desk.deviceRoot], {
    stdio: ["ignore", "pipe", "inherit"],
    windowsHide: true,
  });
  const [line] = (await once(listener.stdout!, "data")) as [Buffer];
  const lan = { host: "127.0.0.1", port: await startWire(Number(line)) };
  const known = { nodeId: "desk", role: "hub", publicKeyPem: deskKey, lan };
  writeMeshNodeConfig(laptop.deviceRoot, settings("worker", "laptop", [known]));
});
afterEach(async () => {
  onMiddle = undefined;
  const exited = listener.exitCode ?? listener.signalCode;
  if (exited === null && listener.kill("SIGKILL")) await once(listener, "exit");
  for (const socket of sockets) socket.destroy();
  wire.close();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

const cli = (argv: readonly string[], preload: readonly string[] = []) =>
  spawnCapture(node, [...preload, forge, ...argv, "--json"], {
    cwd: join(base, "laptop/project"),
    env: {
      ...process.env,
      FORGE_DEVICE_ROOT: laptop.deviceRoot,
      FORGE_DAEMON: "0",
    },
    timeout: 60_000,
  });
async function ask(argv: readonly string[]) {
  const { stdout, stderr } = await cli(argv);
  const start = stdout.indexOf('{"ok"');
  if (start < 0) throw new Error(stdout + stderr);
  return JSON.parse(stdout.slice(start)) as ResultEnvelope;
}
async function refused(argv: readonly string[], message: string) {
  const reply = await ask(argv);
  if (reply.ok) throw new Error(JSON.stringify(reply));
  expect(reply.error.message).toContain(message);
  expect(laptop.stored()).toEqual([]);
  expect(await laptop.rows()).toEqual([]);
}
async function put(name: string, bytes: Uint8Array) {
  desk.write(name, bytes);
  return (await desk.ok("artifact", "put", name)).artifact;
}
async function offer(id: string, to = "laptop") {
  const words = ["artifact", "offer", id, "--to", to, "--from", "desk"];
  return printed((await desk.ok(...words)).command);
}
async function copied(argv: readonly string[], bytes: Uint8Array) {
  const reply = await ask(argv);
  if (!reply.ok) throw new Error(JSON.stringify(reply));
  const { artifact } = reply.result as Shared;
  expect(await ask(["artifact", "get", artifact.id, "copy"])).toMatchObject({
    ok: true,
  });
  expect(laptop.read("copy").equals(bytes)).toBe(true);
  fs.rmSync(join(base, "laptop/project/copy"));
}
const large = async () => {
  const bytes = randomBytes(ARTIFACT_BYTES);
  const { id } = await put("large.bin", bytes);
  return { id, bytes, fetch: await offer(id) };
};

test("files offered while the listener runs arrive whole, and a long pause or a status question does not cut them", async () => {
  const small = Buffer.from("plain words");
  const { id } = await put("small.txt", small);
  const others = await offer(id, "phone");
  await refused(others, notOffered);
  await copied(await offer(id), small);

  const { bytes, fetch } = await large();
  let during: ResultEnvelope | undefined;
  onMiddle = async () => {
    during = await ask(["mesh", "status", "desk"]);
    await Bun.sleep(LONGER_THAN_A_STATUS_LIMIT_MS);
  };
  await copied(fetch, bytes);
  expect(during).toMatchObject({
    ok: true,
    result: { name: "desk", up: true },
  });
});

test("a file withdrawn during its download, and a device removed during its download, get nothing", async () => {
  const { id, fetch } = await large();
  let withdrawn: Shared | undefined;
  onMiddle = async () => {
    withdrawn = await desk.ok("artifact", "withdraw", id);
  };
  await refused(fetch, notOffered);
  expect(withdrawn).toMatchObject({ withdrawn: true });

  await offer(id);
  const others = settings("hub", "desk", peers.slice(1));
  onMiddle = () => writeMeshNodeConfig(desk.deviceRoot, others);
  await refused(fetch, "The connection to the other device was lost");
  await refused(fetch, "desk did not accept this device");
});

test("a listener killed during a download leaves nothing on the other device", async () => {
  const { fetch } = await large();
  onMiddle = () => listener.kill("SIGKILL");
  await refused(fetch, "The connection to the other device was lost");
  await refused(fetch, "desk could not be reached");
});

test("a fetch killed during the download, or after its bytes were stored, is cleared by the next one", async () => {
  const { bytes, fetch } = await large();
  const child = spawn(node, [forge, ...fetch], {
    cwd: join(base, "laptop/project"),
    env: {
      ...process.env,
      FORGE_DEVICE_ROOT: laptop.deviceRoot,
      FORGE_DAEMON: "0",
    },
    stdio: "ignore",
    windowsHide: true,
  });
  onMiddle = () => child.kill("SIGKILL");
  await once(child, "exit");
  expect(await laptop.rows()).toMatchObject([{ state: "pending" }]);
  expect(laptop.stored()).toEqual([]);

  const late = await cli(fetch, ["--require", fixture("die-after-store.cjs")]);
  expect(late.stdout, late.stderr).toBe("killed");
  const left = (await laptop.rows()).find((row) => row.state === "pending");
  expect(laptop.stored()).toEqual([String(left?.key)]);

  await copied(fetch, bytes);
  const rows = await laptop.rows();
  const states = rows.map(({ state }) => state).sort();
  expect(states).toEqual(["gc-pending", "gc-pending", "verified"]);
  const kept = rows.find(({ state }) => state === "verified");
  expect(laptop.stored()).toEqual([String(kept?.key)]);
});

test("a command that fetches nothing neither loads the device connection nor reads its settings", async () => {
  fs.writeFileSync(join(laptop.deviceRoot, "mesh-node.json"), "damaged");
  laptop.write("a.txt", "plain words");
  const hook = `import { registerHooks } from "node:module";
    registerHooks({ load(url, context, next) {
      if (/mesh-(commands|node|exchange|ssh)\\.js/.test(url)) console.log(url);
      return next(url, context);
    } });`;
  const watched = `data:text/javascript,${encodeURIComponent(hook)}`;
  const { stdout } = await cli(
    ["artifact", "put", "a.txt"],
    ["--import", watched],
  );
  expect(stdout).toStartWith('{"ok":true');
  const fetch = ["artifact", "fetch", `sha256:${"a".repeat(64)}`, "desk", "b"];
  const fetching = await cli(fetch, ["--import", watched]);
  expect(fetching.stdout).toContain("mesh-commands.js");
});
