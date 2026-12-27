import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCommand } from "../../../cloud/src/issue-commands.ts";
import { createAssembly, localContext } from "../../../src/assembly/index.ts";
import { relay } from "../../fixtures/owner-approval.ts";

const posixTest = process.platform === "win32" ? test.skip : test;
const effects = ["artifact-store:read", "artifact-store:write"];
const bytes = Buffer.from([0, 255, 137, 80, 78, 71]);
const input = {
  key: randomUUID(),
  data: bytes.toString("base64"),
  limits: {
    expectedDigest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    maxBytes: 100,
  },
};

function writeBlock(root: string, name: string) {
  const folder = join(root, name);
  mkdirSync(folder);
  const write = (file: string, value: unknown) =>
    writeFileSync(join(folder, file), JSON.stringify(value));
  const op = `${name}.trip`;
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
        input: "any.json",
        output: "any.json",
        context: "project",
        effects,
        idempotent: true,
        callers: ["human", "agent"],
        stability: "experimental",
        timeoutMs: 10_000,
      },
    },
  });
  write("docs.json", {
    operations: { [op]: { title: "Trip", summary: "Store and read bytes." } },
  });
  write("any.json", { type: "object" });
  writeFileSync(
    join(folder, "entry.cjs"),
    `module.exports = { "${op}": async ({ input, services: { store } }) => {
      const before = await store.stat(input.key);
      const put = await store.put(input.key, input.data, input.limits);
      const got = await store.get(input.key, input.limits);
      return { before: before ?? null, put, got };
    } };`,
  );
}

async function project(bound = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "artifact-block-")));
  const id = randomUUID();
  mkdirSync(join(root, ".forge"));
  writeFileSync(
    join(root, ".forge/project.json"),
    JSON.stringify({ schema: 1, id }),
  );
  writeBlock(root, "first");
  writeBlock(root, "second");
  const deviceRoot = join(root, "device");
  const assembly = await createAssembly({ root, deviceRoot });
  let sequence = 0;
  const invoke = (op: string, value: unknown) =>
    assembly.catalog.invoke({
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
    });
  const install = async (name: string) => {
    const path = `./${name}`;
    const checked = await invoke("block.check", { path });
    if (!checked.ok) throw Error(JSON.stringify(checked));
    const { digest } = checked.result as { digest: string };
    expect(await invoke("block.add", { path })).toMatchObject({ ok: true });
    expect(await relay(invoke, "block.admit", { digest })).toMatchObject({
      ok: true,
    });
    return () => relay(invoke, "config.grant", { digest, effects });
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
    assembly,
    invoke,
    install,
    bind,
    stored,
    async [Symbol.asyncDispose]() {
      await assembly.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

posixTest(
  "an installed block needs the grant, then stores only its own bytes",
  async () => {
    await using f = await project();
    const grant = await f.install("first");
    expect(await f.invoke("first.trip", input)).toMatchObject({ ok: false });
    expect(f.stored()).toEqual([]);
    expect(await grant()).toMatchObject({ ok: true });
    const trip = {
      ok: true,
      result: {
        before: null,
        put: { size: bytes.length, created: true },
        got: { size: bytes.length, data: input.data },
      },
    };
    expect(await f.invoke("first.trip", input)).toMatchObject(trip);
    await (
      await f.install("second")
    )();
    expect(await f.invoke("second.trip", input)).toMatchObject(trip);
    expect(f.stored()).toHaveLength(2);
  },
  30_000,
);

posixTest(
  "an installed block cannot store bytes in a cloud-bound project",
  async () => {
    await using f = await project(true);
    await (
      await f.install("first")
    )();
    f.bind();
    expect(await f.invoke("first.trip", input)).toMatchObject({
      ok: false,
      error: {
        code: "UNAVAILABLE",
        message: expect.stringContaining("connected to Forge cloud") as string,
      },
    });
    expect(f.stored()).toEqual([]);
  },
  30_000,
);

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
