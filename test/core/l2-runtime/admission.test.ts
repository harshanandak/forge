import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  renameSync,
  symlinkSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeFileCapture } from "../../../src/adapters/node-runtime/capture.ts";
import {
  Catalog,
  CapturedBlock,
  captureBlock,
} from "../../../src/core/catalog/index.ts";
import { TrustStore, admit, grant } from "../../fixtures/owner-approval.ts";
import { INTERFACE_DOCUMENTS } from "../../../src/generated/schemas.ts";
import type {
  BlockManifest,
  ConfigDocument,
  InterfaceDocument,
} from "../../../src/generated/types.ts";

const operation = {
  input: "input.json",
  output: "output.json",
  context: "stateless",
  effects: [],
  idempotent: true,
  callers: ["human", "agent"],
  stability: "stable",
} as const;
function block(extra: Partial<BlockManifest> = {}) {
  const manifest: BlockManifest = {
    schemaVersion: "forge.block/1",
    id: "example.org/sample",
    version: "1.0.0",
    authorAbi: "forge.author/v1",
    profile: "trusted-action-sync/v1",
    entry: "index.cjs",
    docs: "docs.json",
    operations: {
      "sample.run": { ...operation, effects: [], callers: ["human", "agent"] },
    },
    ...extra,
  };
  return new CapturedBlock(
    new Map([
      ["input.json", "{}"],
      ["output.json", "{}"],
    ]),
    manifest,
  );
}
function catalog(
  captured: CapturedBlock,
  rename?: Record<string, string>,
  enabled = true,
  version = "0.1.0-dev.0",
) {
  const config: ConfigDocument = {
    schemaVersion: "forge.config/1",
    blocks: {
      sample: {
        source: { path: "./sample" },
        enabled,
        ...(rename === undefined ? {} : { rename }),
      },
    },
  };
  // Version is explicit composition input; core does not read package metadata.
  return new Catalog(config, new Map([["sample", captured]]), version);
}

test("capture refuses an intermediate directory swapped after validation", () => {
  const root = mkdtempSync(join(tmpdir(), "capture-race-"));
  try {
    mkdirSync(join(root, "block"));
    mkdirSync(join(root, "outside"));
    mkdirSync(join(root, "block", "nested"));
    writeFileSync(join(root, "block", "nested", "entry"), "inside");
    writeFileSync(join(root, "outside", "entry"), "outside");
    const capture = createNodeFileCapture(() => {
      renameSync(join(root, "block", "nested"), join(root, "saved"));
      symlinkSync(
        join(root, "outside"),
        join(root, "block", "nested"),
        "junction",
      );
    });
    assert.throws(
      () => capture.open(join(root, "block")).value.read("nested/entry", 100),
      /INPUT_CONFLICT|INPUT_INVALID/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 5000);

test("capture refuses a relocated root even when the opened file identity matches", () => {
  const root = mkdtempSync(join(tmpdir(), "capture-root-race-"));
  try {
    mkdirSync(join(root, "block"));
    writeFileSync(join(root, "block", "entry"), "inside");
    const capture = createNodeFileCapture(() => {
      renameSync(join(root, "block"), join(root, "saved"));
      symlinkSync(join(root, "saved"), join(root, "block"), "junction");
    });
    assert.throws(
      () => capture.open(join(root, "block")).value.read("entry", 100),
      /INPUT_CONFLICT/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 5000);

test("reservations apply to final renamed nouns", () => {
  assert.throws(() => catalog(block(), { sample: "catalog" }), /NAME_RESERVED/);
  assert.deepEqual(
    catalog(
      block({
        operations: {
          "catalog.run": { ...operation, effects: [], callers: ["human"] },
        },
      }),
      { catalog: "sample" },
    ).list(),
    ["sample.run"],
  );
}, 5000);

const tracker = INTERFACE_DOCUMENTS.find(
  (doc) => doc.id === "forge.tracker",
) as unknown as InterfaceDocument;
function provider() {
  return block({
    provides: [{ interface: "forge.tracker@1.0.0", noun: "sample" }],
    operations: Object.fromEntries(
      Object.entries(tracker.operations).map(([verb, expected]) => [
        `sample.${verb}`,
        {
          ...operation,
          context: expected.context,
          ...(expected.leaseMode === undefined
            ? {}
            : { leaseMode: expected.leaseMode }),
          idempotent: expected.idempotent,
          effects: expected.access === "write" ? ["sample:write"] : [],
          callers: ["human", "agent"],
        },
      ]),
    ),
  });
}
for (const defect of [
  "missing",
  "context",
  "lease",
  "idempotence",
  "access",
] as const) {
  test(`advertised interface refuses ${defect} before binding`, () => {
    const valid = provider();
    assert.ok(catalog(valid).list().length > 0);
    const operations = { ...valid.manifest.operations };
    const op = { ...operations["sample.update"]! };
    operations["sample.update"] = op;
    const manifest = { ...valid.manifest, operations };
    if (defect === "missing") delete manifest.operations["sample.update"];
    if (defect === "context") {
      op.context = "project";
      delete op.leaseMode;
    }
    if (defect === "lease") op.leaseMode = "acquire";
    if (defect === "idempotence") op.idempotent = true;
    if (defect === "access") op.effects = [];
    assert.throws(() => catalog(block(manifest)), /INTERFACE_INCOMPATIBLE/);
  }, 5000);
}

test("Forge version constraints reject incompatible blocks and accept contract comparator ranges", () => {
  assert.throws(
    () => catalog(block({ forgeVersion: ">=2.0.0 <3.0.0" })),
    /INPUT_INVALID/,
  );
  assert.deepEqual(
    catalog(block({ forgeVersion: ">=0.1.0-dev.0 <1.0.0" })).list(),
    ["sample.run"],
  );
  assert.deepEqual(
    catalog(block({ forgeVersion: ">=2.0.0" }), undefined, false).list(),
    [],
  );
  assert.throws(
    () =>
      new Catalog(
        {
          schemaVersion: "forge.config/1",
          blocks: { sample: { source: { path: "./sample" } } },
        },
        new Map([["sample", block({ forgeVersion: ">=0.0.0" })]]),
      ),
    /INPUT_INVALID/,
  );
}, 5000);

const capturedManifest = (extra: Record<string, unknown> = {}) => ({
  schemaVersion: "forge.block/1",
  id: "example.org/sample",
  version: "1.0.0",
  authorAbi: "forge.author/v1",
  profile: "trusted-action-sync/v1",
  entry: "index.cjs",
  docs: "docs.json",
  operations: { "sample.run": operation },
  ...extra,
});

function capturedFiles(
  manifest: unknown,
  extra: Record<string, string> = {},
): ReadonlyMap<string, string> {
  return new Map<string, string>([
    ["block.json", JSON.stringify(manifest)],
    ["index.cjs", "module.exports = {};"],
    ["docs.json", "{}"],
    ["input.json", "{}"],
    ["output.json", "{}"],
    ...Object.entries(extra),
  ]);
}

function captureFiles(files: ReadonlyMap<string, string>) {
  return captureBlock("./sample", {
    open: () => ({
      ownership: "borrowed",
      value: {
        read: (name) => {
          const text = files.get(name);
          if (text === undefined) throw new Error(`ENOENT: ${name}`);
          return new TextEncoder().encode(text);
        },
      },
    }),
  });
}

test("a manifest without distribution stays valid and keeps its captured digest", () => {
  const block = captureFiles(capturedFiles(capturedManifest()));
  assert.equal(block.manifest.distribution, undefined);
  assert.equal(
    block.digest,
    "sha256:71232fec839afbe9d335bc3f12b8799c0ac6eddaf59c9354f35e8c0b82511933",
  );
}, 5000);

test("capture accepts manifest-only and state distribution declarations", () => {
  const manifestOnly = captureFiles(
    capturedFiles(
      capturedManifest({
        distribution: {
          schemaVersion: "forge.distribution/1",
          manifest: { publish: false },
        },
      }),
    ),
  );
  assert.equal(manifestOnly.manifest.distribution?.manifest?.publish, false);
  const withState = captureFiles(
    capturedFiles(
      capturedManifest({
        distribution: {
          schemaVersion: "forge.distribution/1",
          manifest: { publish: true },
          state: {
            scope: "project",
            protection: "e2ee",
            schema: "state.schema.json",
            containsSecrets: true,
          },
        },
      }),
      { "state.schema.json": JSON.stringify({ type: "object" }) },
    ),
  );
  assert.equal(withState.manifest.distribution?.state?.scope, "project");
  assert.equal(withState.validate("state.schema.json", {}), true);
  assert.equal(withState.validate("state.schema.json", 1), false);
}, 5000);

for (const [name, distribution] of [
  [
    "an unknown property",
    {
      schemaVersion: "forge.distribution/1",
      manifest: { publish: true },
      gateway: {},
    },
  ],
  [
    "an rpc field",
    {
      schemaVersion: "forge.distribution/1",
      manifest: { publish: true },
      rpc: { url: "https://example.org" },
    },
  ],
  [
    "a wrong schemaVersion",
    { schemaVersion: "forge.distribution/3", manifest: { publish: true } },
  ],
  [
    "state with publish false",
    {
      schemaVersion: "forge.distribution/1",
      manifest: { publish: false },
      state: {
        scope: "project",
        protection: "standard",
        schema: "state.json",
      },
    },
  ],
  [
    "containsSecrets with standard protection",
    {
      schemaVersion: "forge.distribution/1",
      manifest: { publish: true },
      state: {
        scope: "user",
        protection: "standard",
        schema: "state.json",
        containsSecrets: true,
      },
    },
  ],
  [
    "a state schema path that escapes the block",
    {
      schemaVersion: "forge.distribution/1",
      manifest: { publish: true },
      state: {
        scope: "org",
        protection: "e2ee",
        schema: "../state.json",
      },
    },
  ],
] as const)
  test(`capture refuses a distribution declaration with ${name}`, () => {
    assert.throws(
      () => captureFiles(capturedFiles(capturedManifest({ distribution }))),
      /INPUT_INVALID/,
    );
  }, 5000);

test("capture refuses a state schema file that was not captured", () => {
  assert.throws(
    () =>
      captureFiles(
        capturedFiles(
          capturedManifest({
            distribution: {
              schemaVersion: "forge.distribution/1",
              manifest: { publish: true },
              state: {
                scope: "org",
                protection: "standard",
                schema: "missing.schema.json",
              },
            },
          }),
        ),
      ),
    /missing\.schema\.json/,
  );
}, 5000);

test("new manifest bytes need fresh admission and no grant carries over; old bytes roll back", () => {
  const base = capturedFiles(capturedManifest());
  const original = captureFiles(base);
  const trust = new TrustStore();
  admit(trust, original.digest);
  grant(trust, original.digest, ["sample:write"]);
  const declared = captureFiles(
    capturedFiles(
      capturedManifest({
        version: "1.1.0",
        distribution: {
          schemaVersion: "forge.distribution/1",
          manifest: { publish: true },
        },
      }),
    ),
  );
  assert.notEqual(declared.digest, original.digest);
  assert.throws(() => trust.check(declared.digest, []), /ADMISSION_REQUIRED/);
  admit(trust, declared.digest);
  assert.throws(
    () => trust.check(declared.digest, ["sample:write"]),
    /GRANT_REQUIRED/,
  );
  const withEffect = captureFiles(
    capturedFiles(
      capturedManifest({
        version: "1.2.0",
        operations: {
          "sample.run": { ...operation, effects: ["sample:write"] },
        },
      }),
    ),
  );
  assert.throws(() => trust.check(withEffect.digest, []), /ADMISSION_REQUIRED/);
  assert.equal(captureFiles(base).digest, original.digest);
  trust.check(original.digest, ["sample:write"]);
}, 5000);

const cooldown = {
  scope: "user",
  kind: "record",
  offline: "queue",
  schema: "cooldown.json",
  containsSecrets: false,
};

function captureStreams(
  streams: unknown,
  files: Record<string, string> = { "cooldown.json": "{}" },
  id = "example.org/sample",
) {
  return captureFiles(
    capturedFiles(
      capturedManifest({
        id,
        distribution: { schemaVersion: "forge.distribution/2", streams },
      }),
      files,
    ),
  );
}

for (const [kind, scope, offline] of [
  ["record", "user", "queue"],
  ["record", "project", "refuse"],
  ["log", "project", "queue"],
])
  test(`capture accepts ${scope} ${kind} with ${offline}`, () => {
    const streams = {
      cooldown: { ...cooldown, scope, kind, offline },
    };
    assert.deepEqual(
      captureStreams(streams).manifest.distribution?.streams,
      streams,
    );
  }, 5000);

for (const [change, error] of [
  [{ scope: "org" }, /cooldown.scope.*user.*project/],
  [{ scope: "device" }, /cooldown.scope.*user.*project/],
  [{ kind: "other" }, /cooldown.kind.*record.*log/],
  [{ offline: "e2ee" }, /cooldown.offline.*refuse.*queue/],
  [{ kind: "log", offline: "refuse" }, /cooldown.offline.*queue/],
  [{ containsSecrets: true }, /cooldown.containsSecrets.*false/],
  [
    { protection: "e2ee" },
    /cooldown.protection.*scope.*kind.*offline.*schema.*containsSecrets/,
  ],
  [{ schema: "../outside.json" }, /cooldown.schema/],
] as const)
  test(`capture refuses stream fields ${JSON.stringify(change)}`, () => {
    assert.throws(
      () => captureStreams({ cooldown: { ...cooldown, ...change } }),
      error,
    );
  }, 5000);

for (const field of Object.keys(cooldown))
  test(`streams require ${field}`, () => {
    assert.throws(
      () =>
        captureStreams({
          cooldown: { ...cooldown, [field]: undefined },
        }),
      /INPUT_INVALID/,
    );
  }, 5000);

test("two blocks can each declare a local cooldown stream", () => {
  for (const id of ["example.org/sample", "other.org/sample"]) {
    const { manifest } = captureStreams({ cooldown }, undefined, id);
    assert.equal(manifest.id, id);
    assert.deepEqual(manifest.distribution?.streams, { cooldown });
  }
}, 5000);

test("capture bounds the stream map and checks names", () => {
  for (const streams of [
    {},
    { "bad name": cooldown },
    { "forge/memory": cooldown },
    { "~builtin/x": cooldown },
    Object.fromEntries(
      Array.from({ length: 17 }, (_, i) => ["item" + i, cooldown]),
    ),
  ])
    assert.throws(() => captureStreams(streams), /INPUT_INVALID/);
}, 5000);

test("every stream schema is captured, checked and digested", () => {
  const streams = {
    cooldown,
    events: { ...cooldown, kind: "log", schema: "events.json" },
  };
  const capture = (schema: string) =>
    captureStreams(streams, { "cooldown.json": "{}", "events.json": schema });
  assert.throws(() => captureStreams(streams), /events\.json/);
  assert.throws(() => capture('{"type":"broken"}'), /type/);
  assert.notEqual(capture("{}").digest, capture('{"type":"object"}').digest);
}, 5000);
