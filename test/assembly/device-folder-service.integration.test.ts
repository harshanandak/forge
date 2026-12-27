import { expect, setDefaultTimeout, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blockCapture } from "../../src/assembly/capture.ts";
import { servesWarm } from "../../src/assembly/engine.ts";
import { createAssembly, localContext } from "../../src/assembly/index.ts";
import {
  assemblyProvides,
  createDeviceFolderService,
} from "../../src/assembly/providers.ts";
import { foregroundRequired } from "../../src/contract/failure.ts";
import { createMcpHandlers } from "../../src/surface/mcp.ts";
import { captureBlock, Catalog } from "../../src/core/catalog/index.ts";
import type { ServiceScope } from "../../src/core/runtime/index.ts";
import { relay } from "../fixtures/owner-approval.ts";

setDefaultTimeout(30_000);

const ID = "example.org/folder";
const FOLDER = "forge.device-folder@1";
const EFFECT = "device-folder:read";
const slot = { slot: "folder", interface: FOLDER };
const operation = {
  input: "value.json",
  output: "value.json",
  context: "device",
  foregroundOnly: true,
  timeoutMs: 1000,
  effects: [EFFECT],
  idempotent: true,
  callers: ["human"],
  stability: "experimental",
};

interface Shape {
  readonly read?: object;
  readonly sibling?: object;
  readonly manifest?: object;
  readonly instance?: object;
}

async function withBlock(
  shape: Shape,
  run: (f: Awaited<ReturnType<typeof open>>) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "forge-device-folder-"));
  try {
    const f = await open(root, shape);
    try {
      await run(f);
    } finally {
      await f.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function open(root: string, shape: Shape) {
  const json = (name: string, value: unknown) =>
    writeFileSync(join(root, name), JSON.stringify(value));
  for (const folder of ["folder", "other", ".forge"])
    mkdirSync(join(root, folder));
  const write = (folder: string, operations: object, manifest: object) => {
    json(`${folder}/forge.block.json`, {
      schemaVersion: "forge.block/1",
      id: `example.org/${folder}`,
      version: "1.0.0",
      authorAbi: "forge.author/v2",
      profile: "trusted-action/v2",
      entry: "index.cjs",
      docs: "docs.json",
      operations,
      ...manifest,
    });
    json(`${folder}/value.json`, { type: "object" });
    json(`${folder}/docs.json`, {
      operations: Object.fromEntries(
        Object.keys(operations).map((op) => [
          op,
          { title: "Folder", summary: "Use a folder." },
        ]),
      ),
    });
    writeFileSync(join(root, folder, "index.cjs"), "module.exports = {};\n");
  };
  write(
    "folder",
    {
      "folder.read": { ...operation, ...shape.read },
      "folder.help": { ...operation, effects: [], ...shape.sibling },
    },
    { requires: [slot], ...shape.manifest },
  );
  write(
    "other",
    { "other.read": { ...operation, effects: [] } },
    { provides: [{ interface: "forge.device-folder@1.0.0", noun: "other" }] },
  );
  json(".forge/config.yaml", {
    schemaVersion: "forge.config/1",
    mcp: { expose: ["folder"] },
    blocks: {
      ...(shape.instance && { other: { source: { path: "./other" } } }),
      folder: { source: { path: "./folder" }, ...shape.instance },
    },
  });
  const assembly = await createAssembly({
    root,
    deviceRoot: join(root, "device"),
    providers: { env: {} },
  });
  let sequence = 0;
  const call = (op: string, input: unknown = {}) =>
    assembly.catalog.invoke({
      schemaVersion: "forge.invocation/1",
      requestId: `folder-${++sequence}`,
      op,
      input,
      caller: "human",
      context: localContext(assembly, { kind: "human", id: "test" }),
    });
  const captured = () => captureBlock(join(root, "folder"), blockCapture);
  return {
    root,
    assembly,
    call,
    captured,
    digest: () => captured().digest,
    check: () => call("block.check", { path: "./folder" }),
    async block() {
      const { result } = await call("block.reconcile");
      return (result as { blocks: Record<string, unknown>[] }).blocks[0]!;
    },
    async approve(op: string, input: Record<string, unknown>) {
      expect(await relay(call, op, input)).toMatchObject({ ok: true });
    },
    close: () => assembly.close(),
  };
}

test("a suitable block is checked, admitted and granted for its exact bytes only", () =>
  withBlock({}, async (f) => {
    const digest = f.digest();
    const grant = { digest, effects: [EFFECT] };
    expect(await f.check()).toMatchObject({ ok: true, result: { digest } });
    expect(await f.call("config.grant", grant)).toHaveProperty(
      "error.code",
      "ADMISSION_REQUIRED",
    );
    await f.approve("block.admit", { digest });
    expect(await f.block()).toMatchObject({
      status: "grants_required",
      missingEffects: [EFFECT],
    });
    await f.approve("config.grant", grant);
    expect(await f.block()).toMatchObject({ status: "ready" });

    appendFileSync(join(f.root, "folder/index.cjs"), "\n");
    expect(await f.block()).toMatchObject({
      status: "admission_required",
      missingEffects: [EFFECT],
    });
  }));

test("the service refuses without the effect and without a typed command", async () => {
  expect(assemblyProvides(FOLDER)).toBe(true);
  const scope = (effects: string[]) =>
    ({
      op: "folder.read",
      effects,
      signal: new AbortController().signal,
      deadline: Date.now() + 10_000,
    }) as unknown as ServiceScope;
  for (const [effects, code] of [
    [[], "EFFECT_UNDECLARED"],
    [[EFFECT], "UNAVAILABLE"],
  ] as const) {
    const service = createDeviceFolderService(scope([...effects]));
    for (const answer of [service.list(), service.read("private-name")]) {
      const error: unknown = await answer.catch((reason: unknown) => reason);
      expect(error).toHaveProperty("error.code", code);
      expect(String(error)).not.toContain("private-name");
      if (code === "UNAVAILABLE")
        expect(String(error)).toContain("needs a command you typed");
    }
  }
});

const refusals: [Shape, string][] = [
  [
    { sibling: { foregroundOnly: false } },
    "folder.help must set foregroundOnly: true",
  ],
  [
    { sibling: { callers: ["human", "agent"] } },
    'folder.help must set callers: ["human"]',
  ],
  [
    { sibling: { context: "stateless" } },
    "folder.help must use device context, not stateless",
  ],
  [
    { sibling: { effects: ["external:mail"] } },
    `folder.help may only have the effect ${EFFECT}, not external:mail`,
  ],
  [
    { read: { effects: [EFFECT, "files:write"] } },
    `folder.read may only have the effect ${EFFECT}, not files:write`,
  ],
  [{ sibling: { retryKey: true } }, "folder.help must not set retryKey"],
  [
    {
      manifest: {
        requires: [
          { ...slot, optional: true },
          { slot: "crypto", interface: "forge.crypto@1", optional: true },
        ],
      },
    },
    "must require no other service, but requires forge.crypto@1",
  ],
  [
    {
      manifest: {
        provides: [{ interface: "example.host@1.0.0", noun: "folder" }],
      },
    },
    "must provide no interface, but provides example.host@1.0.0",
  ],
  [
    {
      manifest: {
        distribution: {
          schemaVersion: "forge.distribution/1",
          manifest: { publish: true },
        },
      },
    },
    "must not declare distribution",
  ],
  [
    { manifest: { enforces: { privacy: "/privacy" } } },
    "must not declare enforces",
  ],
];
const manifestRefusals: Readonly<Record<string, string>> = {
  'folder.help must set callers: ["human"]':
    'operations.folder.help.callers must be ["human"], because only a person can run a foregroundOnly operation',
  "folder.help must not set retryKey":
    "operations.folder.help.retryKey must be left out, because a foregroundOnly operation cannot be retried",
};
for (const [shape, message] of refusals)
  test(`check, admission and assembly refuse a folder block that breaks only: ${message}`, () =>
    withBlock(shape, async (f) => {
      const expected = `Block ${ID} cannot use ${FOLDER}: ${message.startsWith("must") ? "it " : ""}${message}.`;
      const earlier = manifestRefusals[message];
      if (earlier) {
        expect(await f.check()).toMatchObject({
          ok: false,
          error: {
            code: "INPUT_INVALID",
            message: `Invalid input for block manifest of ${ID}:\n${earlier}`,
          },
        });
        expect(
          await f.call("block.admit", { digest: f.digest() }),
        ).toMatchObject({ ok: false });
        expect(f.assembly.catalog.unavailable()).toMatchObject([
          { name: "folder" },
        ]);
        return;
      }
      const refusal = {
        ok: false,
        error: { code: "INPUT_INVALID", message: expected },
      };
      expect(await f.check()).toMatchObject(refusal);
      expect(await f.call("block.admit", { digest: f.digest() })).toMatchObject(
        refusal,
      );
      expect(f.assembly.catalog.unavailable()).toMatchObject([
        { name: "folder", reason: expected },
      ]);
      const blocks = { folder: { source: { path: "./folder" } } };
      expect(
        () =>
          new Catalog(
            { schemaVersion: "forge.config/1", blocks },
            new Map([["folder", f.captured()]]),
          ),
      ).toThrow(expected);
    }));

test("block check applies the folder rules to an instance that is disabled", () =>
  withBlock(
    { sibling: { foregroundOnly: false }, instance: { enabled: false } },
    async (f) => {
      expect(await f.check()).toMatchObject({
        ok: false,
        error: {
          message: expect.stringContaining("must set foregroundOnly") as string,
        },
      });
    },
  ));

test("the folder slot cannot be bound to another block", () =>
  withBlock({ instance: { bind: { folder: "other" } } }, async (f) => {
    expect(f.assembly.catalog.unavailable()).toMatchObject([
      {
        name: "folder",
        error: { code: "PROVIDER_MISSING" },
        reason: expect.stringContaining(
          'bound to "other", but connecting blocks to each other is not supported',
        ) as string,
      },
    ]);
    expect(await f.call("block.admit", { digest: f.digest() })).toMatchObject({
      ok: false,
    });
  }));

test("a folder block cannot be enrolled in a cloud project", () =>
  withBlock({}, async (f) => {
    await f.approve("block.admit", { digest: f.digest() });
    const reply = await f.call("block.enroll", { id: ID });
    expect(reply).toMatchObject({
      ok: false,
      error: {
        code: "INPUT_INVALID",
        message: expect.stringContaining(
          "it can read a folder on this device, which is never shared",
        ) as string,
      },
    });
  }));

test("MCP, a call without the foreground CLI and the warm engine never reach a folder block", () =>
  withBlock({}, async (f) => {
    const digest = f.digest();
    await f.approve("block.admit", { digest });
    await f.approve("config.grant", { digest, effects: [EFFECT] });
    await f.assembly.prepareTrust();
    const { mcpCatalog, exposure, catalog } = f.assembly;
    const handlers = createMcpHandlers(mcpCatalog, exposure);
    const names = JSON.stringify(handlers.listTools());
    const entries = catalog.list().filter(({ blockId }) => blockId === ID);
    expect(entries.map(({ op }) => op).sort()).toEqual([
      "folder.help",
      "folder.read",
    ]);
    for (const { op, declaration } of entries) {
      expect(names).not.toContain(op.replace(".", "_"));
      expect(await handlers.callTool(op.replace(".", "_"), {})).toBeUndefined();
      const refusal = { ok: false, error: foregroundRequired };
      expect(
        await handlers.callTool("catalog_call", { op, input: {} }),
      ).toMatchObject(refusal);
      expect(await f.call(op)).toMatchObject(refusal);
      expect(servesWarm(declaration)).toBe(false);
    }
  }));
