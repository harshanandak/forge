import { expect, test } from "bun:test";
import { resolveComposition } from "../../src/contract/composition.ts";
import type {
  BlockManifest,
  ConfigDocument,
} from "../../src/generated/types.ts";
import { fixture } from "./lib/fixtures.ts";

const base = fixture("blocks/semver/forge.block.json") as BlockManifest;

function manifest(
  id: string,
  requires: NonNullable<BlockManifest["requires"]>,
  provides?: NonNullable<BlockManifest["provides"]>,
): BlockManifest {
  return {
    ...base,
    id,
    operations: {},
    requires,
    ...(provides === undefined ? {} : { provides }),
  };
}

const peer = (id: string): BlockManifest =>
  manifest(
    id,
    [{ slot: "peer", interface: "forge.peer@1", optional: true }],
    [{ interface: "forge.peer@1.0.0", noun: "peer" }],
  );

const provider = (id: string): BlockManifest =>
  manifest(id, [], [{ interface: "forge.peer@1.0.0", noun: "peer" }]);

function config(blocks: ConfigDocument["blocks"]): ConfigDocument {
  return { schemaVersion: "forge.config/1", blocks };
}

function errorsOf(result: ReturnType<typeof resolveComposition>) {
  return result.ok ? [] : result.errors;
}

function bound(name: string, target: string) {
  return { source: { path: name }, bind: { peer: target } };
}

function unbound(name: string) {
  return { source: { path: name } };
}

test("composition refuses a block bound to itself", () => {
  const result = resolveComposition(
    config({ a: bound("a", "a") }),
    new Map([["a", peer("test/a")]]),
  );
  const errors = errorsOf(result);
  expect(errors.map((e) => e.code)).toEqual(["INPUT_INVALID"]);
  expect(errors[0]?.message).toContain("a.peer is bound to itself");
}, 5000);

test("composition refuses a two-block circle once, whatever the listing order", () => {
  const manifests = new Map([
    ["a", peer("test/a")],
    ["b", peer("test/b")],
  ]);
  const forward = resolveComposition(
    config({ a: bound("a", "b"), b: bound("b", "a") }),
    manifests,
  );
  const reversed = resolveComposition(
    config({ b: bound("b", "a"), a: bound("a", "b") }),
    manifests,
  );
  for (const result of [forward, reversed]) {
    const errors = errorsOf(result);
    expect(errors.map((e) => e.code)).toEqual(["INPUT_INVALID"]);
    expect(errors[0]?.message).toContain("a -> b -> a");
  }
}, 5000);

test("composition refuses a three-block circle once, whatever the listing order", () => {
  const manifests = new Map([
    ["a", peer("test/a")],
    ["b", peer("test/b")],
    ["c", peer("test/c")],
  ]);
  const forward = resolveComposition(
    config({ a: bound("a", "b"), b: bound("b", "c"), c: bound("c", "a") }),
    manifests,
  );
  const reversed = resolveComposition(
    config({ c: bound("c", "a"), a: bound("a", "b"), b: bound("b", "c") }),
    manifests,
  );
  for (const result of [forward, reversed]) {
    const errors = errorsOf(result);
    expect(errors.map((e) => e.code)).toEqual(["INPUT_INVALID"]);
    expect(errors[0]?.message).toContain("a -> b -> c -> a");
  }
}, 5000);

test("composition refuses a circle formed by implicit bindings", () => {
  const manifests = new Map([
    [
      "a",
      manifest(
        "test/a",
        [{ slot: "from-b", interface: "forge.b@1", optional: true }],
        [{ interface: "forge.a@1.0.0", noun: "a" }],
      ),
    ],
    [
      "b",
      manifest(
        "test/b",
        [{ slot: "from-a", interface: "forge.a@1", optional: true }],
        [{ interface: "forge.b@1.0.0", noun: "b" }],
      ),
    ],
  ]);
  const result = resolveComposition(
    config({ a: unbound("a"), b: unbound("b") }),
    manifests,
  );
  const errors = errorsOf(result);
  expect(errors.map((e) => e.code)).toEqual(["INPUT_INVALID"]);
  expect(errors[0]?.message).toContain("a -> b -> a");
}, 5000);

test("composition resolves a chain without a circle", () => {
  const result = resolveComposition(
    config({ a: bound("a", "b"), b: bound("b", "c"), c: unbound("c") }),
    new Map([
      ["a", peer("test/a")],
      ["b", peer("test/b")],
      ["c", provider("test/c")],
    ]),
  );
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(
      result.composition.bindings.map((b) => `${b.instance}->${b.provider}`),
    ).toEqual(["a->b", "b->c"]);
  }
}, 5000);

test("composition resolves two consumers of one provider", () => {
  const result = resolveComposition(
    config({ a: bound("a", "c"), b: bound("b", "c"), c: unbound("c") }),
    new Map([
      ["a", peer("test/a")],
      ["b", peer("test/b")],
      ["c", provider("test/c")],
    ]),
  );
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(
      result.composition.bindings.map((b) => `${b.instance}->${b.provider}`),
    ).toEqual(["a->c", "b->c"]);
  }
}, 5000);

test("composition resolves a binding to core", () => {
  const result = resolveComposition(
    config({
      s: { source: { path: "s" }, bind: { state: "core" } },
    }),
    new Map([
      [
        "s",
        manifest("test/state", [{ slot: "state", interface: "forge.state@1" }]),
      ],
    ]),
  );
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.composition.bindings).toEqual([
      {
        instance: "s",
        slot: "state",
        interface: "forge.state@1",
        provider: "core",
      },
    ]);
  }
}, 5000);
