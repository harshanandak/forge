import {
  afterEach,
  beforeEach,
  expect,
  test,
  setDefaultTimeout,
} from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  existsSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer, type Socket } from "node:net";
import { once } from "node:events";
import { meshIdentity } from "../../src/assembly/mesh-identity.ts";
import { listenMesh } from "../../src/assembly/mesh-node.ts";
import { answerMeshStatus } from "../../src/assembly/mesh-status.ts";
import {
  readMeshNodeConfig,
  writeMeshNodeConfig,
} from "../../src/assembly/mesh-config.ts";
import {
  credentialStore,
  openCloudFiles,
  writeBinding,
} from "../../src/assembly/cloud-profile.ts";
import { openStreamOutbox } from "../../src/assembly/stream-outbox.ts";
import { bindingFor, entry } from "./cloud-fixture.ts";
import { runCli } from "../../src/surface/cli.ts";
import { boardText } from "../../src/assembly/text-lines.ts";
import type { McpCandidate } from "../../src/contract/mcp.ts";
import block from "../../src/blocks/mesh/forge.block.json" with { type: "json" };
import inputSchema from "../../src/blocks/mesh/schemas/overview-input.json" with { type: "json" };
import { validateWithSchema } from "../../src/contract/schema.ts";
import schema from "../../src/blocks/mesh/schemas/status-output.json" with { type: "json" };
import * as commands from "../../src/assembly/mesh-commands.ts";

setDefaultTimeout(20000);
let root: string, deviceRoot: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "forge-overview-"));
  deviceRoot = join(root, "desk");
});
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
const view = async () => {
  const result = await commands.meshOverview(
    { root, deviceRoot },
    new AbortController().signal,
  );
  expect(validateWithSchema(schema, result)).toEqual([]);
  return result;
};
test("an unpaired device has no home and makes no key", async () => {
  expect(await view()).toMatchObject({
    home: null,
    peers: [],
    next: ["forge mesh invite"],
  });
  expect(existsSync(deviceRoot)).toBe(false);
});
async function configure(port: number, names: string[]) {
  const desk = await meshIdentity(deviceRoot).acquire();
  const remote = join(root, "remote");
  const key = await meshIdentity(remote).acquire();
  writeMeshNodeConfig(remote, {
    v: 1,
    nodeId: "remote",
    enabled: true,
    role: "hub",
    peers: [
      { nodeId: "desk", role: "worker", publicKeyPem: desk.publicKeyPem() },
    ],
  });
  writeMeshNodeConfig(deviceRoot, {
    v: 1,
    nodeId: "desk",
    enabled: true,
    role: "worker",
    files: true,
    transports: { lan: { enabled: true } },
    peers: names.map((nodeId) => ({
      nodeId,
      role: "hub",
      publicKeyPem: key.publicKeyPem(),
      lan: { host: "127.0.0.1", port },
    })),
  });
  return { remote, key };
}
test("a real trusted listener answers and then becomes unreachable", async () => {
  const { remote, key } = await configure(1, ["remote"]);
  const listener = await listenMesh(
    readMeshNodeConfig(remote),
    {
      privateKey: key.privateKey,
      handle: answerMeshStatus(
        remote,
        { version: "0.0.1", commit: null, dirty: false },
        () =>
          Promise.resolve({
            cpuPressurePct: 1,
            freeDiskMb: 1,
            freeMemoryMb: 1,
          }),
      ),
    },
    { port: 0 },
    new AbortController().signal,
  );
  try {
    await configure(listener.port, ["remote"]);
    writeFileSync(join(deviceRoot, "mesh-tools.json"), "{");
    expect(await view()).toMatchObject({
      next: ["forge mesh status remote"],
      peers: [
        {
          name: "remote",
          status: "up",
          files: "on",
          tools: "unreadable",
          settings: "off",
          build: { version: "0.0.1" },
        },
      ],
    });
  } finally {
    await listener.close();
  }
  expect((await view()).peers).toMatchObject([
    { status: "unreachable", build: null },
  ]);
});
test("three silent devices share one deadline", async () => {
  const sockets: Socket[] = [];
  const server = createServer((socket) => sockets.push(socket));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error();
    await configure(address.port, ["one", "two", "three"]);
    const start = performance.now();
    const result = await view();
    expect(performance.now() - start).toBeLessThan(6800);
    expect(sockets.length).toBeGreaterThanOrEqual(3);
    expect(result.peers.map((p) => p.status)).toEqual([
      "unreachable",
      "unreachable",
      "unreachable",
    ]);
  } finally {
    server.close();
    for (const socket of sockets) socket.destroy();
  }
});
test("an unavailable home keeps its waiting count even with unreadable mesh settings", async () => {
  const binding = bindingFor({ origin: "http://127.0.0.1:1" });
  writeBinding(root, binding);
  await meshIdentity(deviceRoot).acquire();
  const box = await openStreamOutbox(deviceRoot, "desk", "", binding);
  try {
    box.enqueue("queue", {
      scope: "project",
      block: "io.example/test",
      name: "events",
      author: "owner",
      body: "null",
      kind: "log",
    });
  } finally {
    await box.close();
  }
  writeFileSync(join(deviceRoot, "mesh-node.json"), "{");
  expect(await view()).toMatchObject({
    local: { configuration: "unreadable" },
    home: { reachable: "unknown", waiting: 1 },
    next: ["forge remote status"],
  });
});

test("the foreground handler renders the overview only without a name", async () => {
  const op = "mesh.status";
  const target = {
    op,
    builtin: true,
    admitted: true,
    declaredOp: op,
    blockId: "forge/mesh",
    declaration: block.operations[op],
    inputSchema,
    outputSchema: schema,
    docs: { title: "Status", summary: "Status" },
  } as McpCandidate;
  const run = (...args: string[]) =>
    runCli(
      {
        list: () => [target],
        textLines: boardText,
        invoke: (request, signal) =>
          commands.foreground.get(op)!(
            request,
            target,
            { root, deviceRoot, manifestRoot: root, stateRoot: root },
            signal,
          ),
      },
      ["mesh", "status", ...args],
      {
        caller: "human",
        context: {
          device: { id: "desk" },
          actor: { kind: "human", id: "owner" },
        },
      },
    );
  expect((await run()).stdout).toContain("Next  forge mesh invite");
  expect(JSON.parse((await run("--json")).stdout)).toMatchObject({
    ok: true,
    result: { home: null, peers: [] },
  });
  expect(JSON.parse((await run("absent")).stdout)).toMatchObject({
    ok: false,
    error: { code: "INPUT_INVALID" },
  });
});

test("a nested checkout directory shows the project home", async () => {
  const checkout = join(root, "project");
  const nested = join(checkout, "src", "nested");
  mkdirSync(nested, { recursive: true });
  mkdirSync(join(checkout, ".git"));
  const binding = bindingFor();
  writeBinding(checkout, binding);
  const result = await commands.meshOverview(
    { root: nested, deviceRoot },
    new AbortController().signal,
  );
  expect(result.home?.project).toBe(binding.project);
  expect(existsSync(deviceRoot)).toBe(false);
});
test("expired access retains the saved deadline and remote status hint", async () => {
  writeBinding(root, bindingFor());
  const saved = entry(Date.UTC(2020, 0, 1));
  const store = credentialStore(openCloudFiles({ deviceRoot }));
  await store.save(saved);
  const result = await view();
  expect({ expiresAt: result.home?.expiresAt, next: result.next }).toEqual({
    expiresAt: saved.expiresAt,
    next: ["forge mesh invite", "forge remote status"],
  });
});
