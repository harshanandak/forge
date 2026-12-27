import { expect, setDefaultTimeout, test } from "bun:test";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import { SCHEMA_BASE } from "../../../src/contract/documents.ts";
import {
  SchemaRegistry,
  type SchemaObject,
} from "../../../src/contract/schema.ts";
import {
  captureBlock,
  Catalog,
  type CapturedBlock,
} from "../../../src/core/catalog/index.ts";
import { Runtime } from "../../../src/core/runtime/index.ts";
import {
  TrustStore,
  type OwnerApproval,
} from "../../../src/core/trust/index.ts";
import { nodeRunIsolation } from "../../../src/adapters/node-runtime/isolation.ts";
import { SCHEMA_DOCUMENTS } from "../../../src/generated/schemas.ts";
import type { BlockSource } from "../../../src/generated/types.ts";
import { fixture } from "../../contract/lib/fixtures.ts";
import {
  captureExternal,
  externalFiles,
  externalManifest,
  externalOperation,
  memoryFiles,
} from "../../fixtures/external-block.ts";

setDefaultTimeout(10_000);

function refusal(run: () => unknown): ForgeFailure["error"] {
  try {
    run();
  } catch (error) {
    if (error instanceof ForgeFailure) return error.error;
    throw error;
  }
  throw new Error("expected a refusal");
}

const inProcess = {
  schemaVersion: "forge.block/1",
  id: "org.example/greeter",
  version: "1.0.0",
  authorAbi: "forge.author/v2",
  profile: "trusted-action/v2",
  entry: "server.mjs",
  docs: "docs.json",
  operations: { "greeter.hello": { ...externalOperation, effects: [] } },
};

test("an external block is captured with its program and never needs an entry", () => {
  const block = captureExternal();
  expect(block.manifest.entry).toBeUndefined();
  expect(block.text("server.mjs")).toContain("evaluated inside Forge");
});

test("changing one byte of the program changes the block digest", () => {
  const program = "process.exit(0)";
  expect(captureExternal(undefined, `${program};`).digest).not.toBe(
    captureExternal(undefined, program).digest,
  );
});

test("an in-process block keeps the digest it had before external blocks existed", () => {
  const block = captureBlock(
    "./block",
    memoryFiles(externalFiles(inProcess, "module.exports = {}")),
  );
  expect(block.digest).toBe(
    "sha256:c02e5f89d7c600c12739bf118c32f92949690c562ca8a135ddccb4a04921a9f8",
  );
});

const { external } = externalManifest;
const readsEnvironment = {
  "greeter.hello": {
    ...externalOperation,
    effects: ["external:process", "environment:read"],
  },
};
for (const [name, manifest, expected] of [
  [
    "both an entry and an external program",
    { ...externalManifest, entry: "server.mjs" },
    "entry",
  ],
  [
    "an author ABI on an external program",
    { ...externalManifest, authorAbi: "forge.author/v2" },
    "authorAbi",
  ],
  [
    "a NUL in a fixed argument",
    { ...externalManifest, external: { ...external, args: ["a\0b"] } },
    "external.args",
  ],
  [
    "an external profile without a program",
    { ...externalManifest, external: undefined },
    "external",
  ],
  [
    "an in-process profile with an external program",
    {
      ...inProcess,
      external,
      operations: { "greeter.hello": externalOperation },
    },
    "external",
  ],
  [
    "an in-process profile without an entry",
    { ...inProcess, entry: undefined },
    "entry",
  ],
  [
    "slots an external program cannot use",
    {
      ...externalManifest,
      requires: [{ slot: "state", interface: "forge.state@1" }],
    },
    "requires",
  ],
  [
    "an unknown protocol",
    { ...externalManifest, external: { ...external, protocol: "http" } },
    "protocol",
  ],
  [
    "a program looked up by name",
    { ...externalManifest, external: { ...external, program: "npx" } },
    "program",
  ],
  [
    "a program outside the block",
    {
      ...externalManifest,
      external: { ...external, program: "../server.mjs" },
    },
    "program",
  ],
  [
    "an environment value",
    {
      ...externalManifest,
      external: { ...external, env: ["REGION=eu"] },
      operations: readsEnvironment,
    },
    "external.env",
  ],
  [
    "an operation without a tool",
    {
      ...externalManifest,
      operations: {
        ...externalManifest.operations,
        "greeter.wave": externalOperation,
      },
    },
    'names no tool for operation "greeter.wave"',
  ],
  [
    "a tool for an undeclared operation",
    {
      ...externalManifest,
      external: {
        ...external,
        tools: { ...external.tools, "greeter.wave": "wave" },
      },
    },
    "names an operation that is not declared",
  ],
  [
    "an operation that hides the separate process",
    {
      ...externalManifest,
      operations: { "greeter.hello": { ...externalOperation, effects: [] } },
    },
    'must include "external:process"',
  ],
  [
    "environment variables without the effect a person grants",
    { ...externalManifest, external: { ...external, env: ["REGION"] } },
    'must include "environment:read"',
  ],
  [
    "a retry key",
    {
      ...externalManifest,
      operations: { "greeter.hello": { ...externalOperation, retryKey: true } },
    },
    "retryKey",
  ],
] as const)
  test(`check refuses ${name}`, () => {
    const error = refusal(() => captureExternal(manifest));
    expect(error.code).toBe("INPUT_INVALID");
    expect(error.message).toContain(expected);
  });

for (const name of [
  "FORGE_HOME",
  "NODE_OPTIONS",
  "LD_PRELOAD",
  "GITHUB_TOKEN",
  "HTTP_AUTHORIZATION",
  "PROXY_AUTH",
  "AWS_SECRET_ACCESS_KEY",
  "OPENAI_API_KEY",
  "DB_PASSWORD",
  "SSH_AUTH_SOCK",
])
  test(`check refuses to hand ${name} to a program`, () => {
    const error = refusal(() =>
      captureExternal({
        ...externalManifest,
        external: { ...external, env: ["REGION", name] },
        operations: readsEnvironment,
      }),
    );
    expect(error.message).toContain(name);
    expect(error.message).not.toContain('"REGION"');
  });

test("a Forge from before external blocks refuses the manifest and names the profile", () => {
  const old = fixture(
    "blocks/schema-before-external-process.json",
  ) as SchemaObject;
  const registry = new SchemaRegistry(
    [...SCHEMA_DOCUMENTS.filter(({ $id }) => $id !== old.$id), old],
    SCHEMA_BASE,
  );
  expect(registry.validate("block.json", inProcess)).toEqual([]);
  const pointers = registry
    .validate("block.json", externalManifest)
    .map(({ pointer }) => pointer);
  expect(pointers).toContain("/profile");
  expect(pointers).toContain("/external");
  expect(pointers).toContain("/entry");
});

function catalog(source: BlockSource, block: CapturedBlock): Catalog {
  return new Catalog(
    { schemaVersion: "forge.config/1", blocks: { greeter: { source } } },
    new Map([["greeter", block]]),
  );
}

test("a package pinned to a digest is refused when the captured block differs", () => {
  const block = captureExternal();
  const pinned = { package: "greeter", digest: block.digest };
  expect(catalog(pinned, block).list()).toEqual(["greeter.hello"]);
  const changed = captureExternal(undefined, "process.exit(1)");
  const error = refusal(() => catalog(pinned, changed));
  expect(error.code).toBe("INPUT_CONFLICT");
  expect(error.message).toContain(block.digest);
  expect(error.message).toContain(changed.digest);
  expect(catalog({ package: "greeter" }, changed).list()).toHaveLength(1);
});

test("a block that provides an interface Forge does not know is refused by name", () => {
  const block = captureExternal({
    ...externalManifest,
    provides: [{ interface: "example.host@1.0.0" }],
  });
  const error = refusal(() => catalog({ path: "./block" }, block));
  expect(error.code).toBe("INTERFACE_INCOMPATIBLE");
  expect(error.message).toContain("example.host@1.0.0");
  expect(error.message).toContain("forge.tracker@1.0.0");
});

test("an external program is never evaluated inside Forge's own process", async () => {
  const block = captureExternal();
  const trust = new TrustStore(undefined, () => true);
  const approval = {} as OwnerApproval;
  trust.admit(approval, block.digest);
  trust.grant(approval, block.digest, ["external:process"]);
  const runtime = new Runtime(catalog({ path: "./block" }, block), trust, {
    isolation: nodeRunIsolation,
  });
  expect(
    await runtime.invoke({
      schemaVersion: "forge.invocation/1",
      requestId: "external-1",
      op: "greeter.hello",
      input: { name: "Ada" },
      caller: "human",
      context: {},
    }),
  ).toMatchObject({ ok: false, error: { code: "PROVIDER_MISSING" } });
});
