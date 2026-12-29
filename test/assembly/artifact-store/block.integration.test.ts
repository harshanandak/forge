import { expect, spyOn, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseCommand } from "../../../cloud/src/issue-commands.ts";
import { createProcessPort } from "../../../src/adapters/process/index.ts";
import * as folder from "../../../src/assembly/artifact-folder.ts";
import { privateArtifactStore } from "../../../src/assembly/artifact-folder.ts";
import type { DeviceConnection } from "../../../src/assembly/artifact-transfer/connect.ts";
import { createAssembly, localContext } from "../../../src/assembly/index.ts";
import { writeMeshNodeConfig } from "../../../src/assembly/mesh-config.ts";
import type { ProcessPort } from "../../../src/ports/process.ts";
import { relay } from "../../fixtures/owner-approval.ts";

const effects = [
  "artifact-store:read",
  "artifact-store:write",
  "files:read",
  "files:write",
];
const sharing = "external:share-artifacts-with-devices";
const fetching = [
  "artifact-store:write",
  "external:fetch-artifacts-from-devices",
];
const bytes = Buffer.from([0, 255, 137, 80, 78, 71]);
const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const input = { key: randomUUID(), output: "first.png" };

function writeBlock(root: string, name: string, strict: boolean) {
  const folder = join(root, name);
  mkdirSync(folder);
  const write = (file: string, value: unknown) =>
    writeFileSync(join(folder, file), JSON.stringify(value));
  const op = `${name}.trip`;
  const share = `${name}.share`;
  const fetch = `${name}.fetch`;
  const rules = {
    input: "any.json",
    output: "any.json",
    context: "project",
    idempotent: true,
    callers: ["human", "agent"],
    stability: "experimental",
    timeoutMs: 10_000,
  };
  write("forge.block.json", {
    schemaVersion: "forge.block/1",
    id: `example.org/${name}`,
    version: "1.0.0",
    authorAbi: "forge.author/v2",
    profile: "trusted-action/v2",
    entry: "entry.cjs",
    docs: "docs.json",
    requires: [{ slot: "store", interface: "forge.artifact-store@1" }],
    operations: {
      [op]: {
        ...rules,
        effects,
        ...(strict && { processContainment: "strict" }),
      },
      [share]: { ...rules, effects: [sharing] },
      [fetch]: { ...rules, effects: fetching },
    },
  });
  write("docs.json", {
    operations: {
      [op]: { title: "Trip", summary: "Store and read bytes." },
      [share]: { title: "Share", summary: "Offer bytes to a device." },
      [fetch]: { title: "Fetch", summary: "Fetch bytes from a device." },
    },
  });
  write("any.json", { type: "object" });
  writeFileSync(
    join(folder, "entry.cjs"),
    `module.exports = { "${op}": async ({ input, services: { store } }) => {
      const before = await store.stat(input.key);
      const put = await store.putFile(input.key, "shot.png", { maxBytes: 100 });
      const got = await store.getFile(input.key, input.output, {
        expectedDigest: put.digest,
        maxBytes: 100,
      });
      return { before: before ?? null, put, got };
    }, "${share}": async ({ input, services: { store } }) => {
      if (input.key) await store.offer(input.key, input.digest, ["laptop"]);
      return { offers: await store.offers() };
    }, "${fetch}": async ({ input, services: { store } }) => {
      const saved = await store.fetch(input.digest, "hub", { maxBytes: 100 });
      if (input.again) await store.fetch(input.digest, "hub", { maxBytes: 100 });
      return saved;
    }
    };`,
  );
}

async function project(
  bound = false,
  contained?: boolean,
  connectDevice?: DeviceConnection,
) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "artifact-block-")));
  const root = join(base, "project");
  const id = randomUUID();
  execFileSync("git", ["init", "-q", root]);
  writeFileSync(join(root, "shot.png"), bytes);
  mkdirSync(join(root, ".forge"));
  writeFileSync(
    join(root, ".forge/project.json"),
    JSON.stringify({ schema: 1, id }),
  );
  writeBlock(root, "first", contained !== undefined);
  writeBlock(root, "second", false);
  const port = createProcessPort({
    supervision: {
      cleanupTimeoutMs: 1000,
      pollIntervalMs: 25,
      drainTimeoutMs: 1000,
      maxConcurrent: 1,
    },
  });
  const processPort: ProcessPort = {
    ...port,
    containment: () =>
      Promise.resolve(
        contained
          ? { available: true, backend: "windows-job" }
          : { available: false, reason: "fixture" },
      ),
    run: (executable, args, options) =>
      port.run(executable, args, { ...options, containment: "supervised" }),
  };
  const deviceRoot = join(base, "device");
  const requests: string[] = [];
  const fetch = Object.assign(
    (url: string | URL | Request) => {
      requests.push(url instanceof Request ? url.url : String(url));
      return Promise.reject(new Error("no network in this test"));
    },
    { preconnect: () => undefined },
  );
  const assembly = await createAssembly({
    root,
    deviceRoot,
    providers: {
      cloudLogin: { fetch },
      ...(contained !== undefined && { processPort }),
    },
    ...(connectDevice && { connectDevice }),
  });
  const network = spyOn(globalThis, "fetch").mockImplementation(fetch);
  let sequence = 0;
  const invoke = (op: string, value: unknown, signal?: AbortSignal) =>
    assembly.catalog.invoke(
      {
        schemaVersion: "forge.invocation/1",
        requestId: `artifact-${++sequence}`,
        op,
        input: value,
        caller: "human",
        context: localContext(
          assembly,
          { kind: "human", id: "fixture" },
          "fixture",
        ),
      },
      signal,
    );
  const install = async (name: string) => {
    const path = `./${name}`;
    const checked = await invoke("block.check", { path });
    if (!checked.ok) throw Error(JSON.stringify(checked));
    const { digest } = checked.result as { digest: string };
    expect(await invoke("block.add", { path })).toMatchObject({ ok: true });
    expect(await relay(invoke, "block.admit", { digest })).toMatchObject({
      ok: true,
    });
    return (allowed = effects) =>
      relay(invoke, "config.grant", { digest, effects: allowed });
  };
  const bind = () => {
    if (bound)
      writeFileSync(
        join(root, ".forge/cloud.json"),
        JSON.stringify({
          schema: 1,
          identity: id,
          origin: "https://cloud.example",
          project: "sample",
        }),
      );
  };
  const stored = () =>
    readdirSync(deviceRoot).filter((name) => name.startsWith("artifact-store"));
  return {
    root,
    deviceRoot,
    assembly,
    invoke,
    install,
    bind,
    stored,
    requests,
    async [Symbol.asyncDispose]() {
      await assembly.close();
      network.mockRestore();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test("an installed block needs the grant, then stores only its own bytes", async () => {
  await using f = await project();
  const grant = await f.install("first");
  expect(await f.invoke("first.trip", input)).toMatchObject({ ok: false });
  expect(f.stored()).toEqual([]);
  expect(await grant()).toMatchObject({ ok: true });
  const trip = {
    ok: true,
    result: {
      before: null,
      put: {
        digest,
        size: bytes.length,
        created: true,
        scanned: false,
        personalData: false,
      },
      got: { size: bytes.length },
    },
  };
  expect(await f.invoke("first.trip", input)).toMatchObject(trip);
  expect(readFileSync(join(f.root, "first.png"))).toEqual(bytes);
  await (
    await f.install("second")
  )();
  const other = { ...input, output: "second.png" };
  expect(await f.invoke("second.trip", other)).toMatchObject(trip);
  expect(f.stored()).toHaveLength(2);
}, 30_000);

for (const contained of [true, false])
  test(`a strict operation ${contained ? "runs" : "is refused"} when containment is ${contained ? "" : "un"}available`, async () => {
    await using f = await project(false, contained);
    await (
      await f.install("first")
    )();
    expect(await f.invoke("first.trip", input)).toMatchObject(
      contained
        ? { ok: true, result: { got: { size: bytes.length } } }
        : { ok: false, error: { code: "CONTAINMENT_UNAVAILABLE" } },
    );
    expect(f.stored()).toHaveLength(contained ? 1 : 0);
  }, 30_000);

test("sharing is approved by name, and only the block that stored the bytes can offer them", async () => {
  await using f = await project();
  const { publicKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ format: "pem", type: "spki" });
  writeMeshNodeConfig(f.deviceRoot, {
    v: 1,
    peers: [{ nodeId: "laptop", role: "worker", publicKeyPem }],
  });
  const grant = await f.install("first");
  await grant();
  expect(await f.invoke("first.trip", input)).toMatchObject({ ok: true });
  const wanted = { key: input.key, digest };
  expect(await f.invoke("first.share", wanted)).toMatchObject({ ok: false });
  const block = await f.invoke("block.check", { path: "./first" });
  const code = (block as { result: { digest: string } }).result.digest;
  const asked = await f.invoke("config.grant", {
    digest: code,
    effects: [sharing],
  });
  expect(asked).toMatchObject({
    result: {
      request: {
        ask: expect.stringContaining(
          `Grant effects "${sharing}" to block "example.org/first"`,
        ) as string,
      },
    },
  });
  await grant([sharing]);
  expect(await f.invoke("first.share", wanted)).toMatchObject({
    ok: true,
    result: { offers: [{ ...wanted, devices: ["laptop"] }] },
  });
  await (
    await f.install("second")
  )([sharing]);
  expect(await f.invoke("second.share", {})).toMatchObject({
    ok: true,
    result: { offers: [] },
  });
  expect(await f.invoke("second.share", wanted)).toMatchObject({ ok: false });
  const revoked = { digest: code, effects: [sharing] };
  expect(await relay(f.invoke, "block.revoke", revoked)).toMatchObject({
    ok: true,
  });
  await grant([sharing]);
  expect(await f.invoke("first.share", {})).toMatchObject({
    ok: true,
    result: { offers: [] },
  });
}, 30_000);

test("an installed block fetches through the host's device connection, and is refused without one", async () => {
  const asked: string[] = [];
  const connect: DeviceConnection = (device, _signal, use) => {
    asked.push(device);
    const reply = `forge-artifact/1 ${digest} ${bytes.length}\n`;
    return use({
      exchange: () =>
        Promise.resolve(Buffer.concat([Buffer.from(reply), bytes])),
    });
  };
  await using off = await project();
  await using on = await project(false, undefined, connect);
  for (const f of [off, on]) await (await f.install("first"))(fetching);
  expect(await off.invoke("first.fetch", { digest })).toMatchObject({
    ok: false,
    error: {
      message:
        "Device connections are off on this device, so nothing was fetched",
    },
  });
  expect(await on.invoke("first.fetch", { digest })).toMatchObject({
    ok: true,
    result: { digest, size: bytes.length, scanned: false },
  });
  expect(asked).toEqual(["hub"]);
}, 30_000);

for (const handedOff of [false, true])
  test(`cancelled installed fetch reports the key ${handedOff ? "after handler receipt" : "when removal fails"}`, async () => {
    const cancel = new AbortController();
    let attempts = 0;
    const connect: DeviceConnection = async (_device, _signal, use) => {
      if (++attempts === 2) {
        cancel.abort();
        throw new Error("stopped");
      }
      const reply = `forge-artifact/1 ${digest} ${bytes.length}\n`;
      const saved = await use({
        exchange: () =>
          Promise.resolve(Buffer.concat([Buffer.from(reply), bytes])),
      });
      if (!handedOff) cancel.abort();
      return saved;
    };
    await using f = await project(false, undefined, connect);
    await (
      await f.install("first")
    )(fetching);
    const store = privateArtifactStore(join(f.deviceRoot, "copies"));
    let published = "";
    const deleted: string[] = [];
    const open = spyOn(folder, "privateArtifactStore").mockReturnValue({
      ...store,
      async put(key, body, options) {
        const result = await store.put(key, body, options);
        published = key;
        return result;
      },
      delete(key) {
        deleted.push(key);
        return Promise.reject(new Error("cannot remove copy"));
      },
    });
    try {
      const result = await f.invoke(
        "first.fetch",
        { digest, again: handedOff },
        cancel.signal,
      );
      expect(published).not.toBe("");
      expect(result).toMatchObject({
        ok: false,
        error: { code: "INVOCATION_CANCELLED" },
      });
      const warning = result.warnings.find(
        (entry) => entry.code === "SERVICE_CLEANUP_FAILED",
      );
      expect(warning?.message).toContain(published);
      expect(deleted).toEqual(handedOff ? [] : [published]);
      expect((await store.get(published, { maxBytes: 100 })).body).toEqual(
        bytes,
      );
    } finally {
      open.mockRestore();
    }
  }, 30_000);

test("a cloud-connected project stores bytes on this device and sends nothing", async () => {
  await using f = await project(true);
  await (
    await f.install("first")
  )();
  f.bind();
  expect(await f.invoke("first.trip", input)).toMatchObject({
    ok: true,
    result: { put: { created: true }, got: { size: bytes.length } },
  });
  expect(readFileSync(join(f.root, "first.png"))).toEqual(bytes);
  expect(f.stored()).toHaveLength(1);
  expect(f.requests).toEqual([]);
  expect(existsSync(join(f.root, ".forge/state.sqlite"))).toBe(false);
}, 30_000);

test("the CLI stores and restores bytes below a linked device parent", async () => {
  await using f = await project();
  const grant = await f.install("first");
  expect(await grant()).toMatchObject({ ok: true });
  const link = resolve(f.deviceRoot, "..", "linked");
  symlinkSync(resolve(f.deviceRoot, ".."), link, "junction");
  const cli = resolve(import.meta.dirname, "../../../bin/forge.ts");
  const child = spawnSync(
    "node",
    [cli, "first", "trip", "--input", JSON.stringify(input)],
    {
      cwd: f.root,
      encoding: "utf8",
      env: {
        ...process.env,
        FORGE_DEVICE_ROOT: join(link, "device"),
        FORGE_DAEMON: "0",
      },
    },
  );
  expect(child.status, child.stdout + child.stderr).toBe(0);
  expect(JSON.parse(child.stdout)).toMatchObject({
    ok: true,
    result: { put: { digest, created: true }, got: { size: bytes.length } },
  });
  expect(readFileSync(join(f.root, input.output))).toEqual(bytes);
}, 30_000);

test("a put killed before it publishes leaves no artifact", async () => {
  await using f = await project();
  const key = randomUUID();
  const device = f.deviceRoot;
  mkdirSync(device, { recursive: true });
  const script = resolve(
    import.meta.dirname,
    "../../node-fixtures/artifact-service-put.ts",
  );
  const child = spawnSync("node", [script, f.root, device, key], {
    encoding: "utf8",
    windowsHide: true,
  });
  expect(child.stdout, child.stderr).toBe("staged");
  expect(child.status).not.toBe(0);
  const [folder] = f.stored();
  const store = privateArtifactStore(join(device, folder!));
  expect(await store.stat(key)).toBeUndefined();
  expect(readdirSync(join(device, folder!))).not.toContain(key);
}, 30_000);

test("a fresh install has no artifact command", async () => {
  await using f = await project();
  expect(
    f.assembly.catalog.list().filter((op) => /artifact/i.test(op.op)),
  ).toEqual([]);
}, 30_000);

test("hosted and self-hosted servers refuse an installed block's operation", () => {
  expect(() =>
    parseCommand(
      JSON.stringify({ requestId: "r1", op: "first.trip", input, context: {} }),
      {} as Parameters<typeof parseCommand>[1],
    ),
  ).toThrow("No such command");
}, 5000);
