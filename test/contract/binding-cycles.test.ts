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

test("composition resolves an instance named core explicitly bound to core", () => {
  const result = resolveComposition(
    config({
      core: { source: { path: "core" }, bind: { state: "core" } },
    }),
    new Map([
      [
        "core",
        manifest("test/state", [{ slot: "state", interface: "forge.state@1" }]),
      ],
    ]),
  );
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.composition.bindings).toEqual([
      {
        instance: "core",
        slot: "state",
        interface: "forge.state@1",
        provider: "core",
      },
    ]);
  }
}, 5000);

test("composition refuses two separate circles with two errors", () => {
  const manifests = new Map([
    ["a", peer("test/a")],
    ["b", peer("test/b")],
    ["c", peer("test/c")],
    ["d", peer("test/d")],
  ]);
  const forward = resolveComposition(
    config({
      a: bound("a", "b"),
      b: bound("b", "a"),
      c: bound("c", "d"),
      d: bound("d", "c"),
    }),
    manifests,
  );
  const reversed = resolveComposition(
    config({
      d: bound("d", "c"),
      b: bound("b", "a"),
      c: bound("c", "d"),
      a: bound("a", "b"),
    }),
    manifests,
  );
  for (const result of [forward, reversed]) {
    const errors = errorsOf(result);
    expect(errors.map((e) => e.code)).toEqual([
      "INPUT_INVALID",
      "INPUT_INVALID",
    ]);
    expect(errors[0]?.message).toContain("a -> b -> a");
    expect(errors[1]?.message).toContain("c -> d -> c");
  }
}, 5000);

test("composition refuses 30 mutually bound blocks without hanging", () => {
  const names = Array.from(
    { length: 30 },
    (_, i) => `b${String(i).padStart(2, "0")}`,
  );
  const blocks: Record<string, ConfigDocument["blocks"][string]> = {};
  const manifests = new Map<string, BlockManifest>();
  for (const name of names) {
    const others = names.filter((other) => other !== name);
    blocks[name] = {
      source: { path: name },
      bind: Object.fromEntries(others.map((other) => [other, other])),
    };
    manifests.set(
      name,
      manifest(
        `test/${name}`,
        others.map((other) => ({
          slot: other,
          interface: "forge.peer@1",
          optional: true,
        })),
        [{ interface: "forge.peer@1.0.0", noun: "peer" }],
      ),
    );
  }
  const result = resolveComposition(config(blocks), manifests);
  const errors = errorsOf(result);
  expect(errors.map((e) => e.code)).toEqual(["INPUT_INVALID"]);
  expect(errors[0]?.message).toContain("binding circle:");
}, 5000);

test("composition resolves a long chain of 5000 blocks without a circle", () => {
  const count = 5000;
  const blocks: Record<string, ConfigDocument["blocks"][string]> = {};
  const manifests = new Map<string, BlockManifest>();
  for (let i = 0; i < count; i += 1) {
    const name = `b${String(i).padStart(4, "0")}`;
    if (i === count - 1) {
      blocks[name] = unbound(name);
      manifests.set(name, provider(`test/${name}`));
    } else {
      const next = `b${String(i + 1).padStart(4, "0")}`;
      blocks[name] = bound(name, next);
      manifests.set(name, peer(`test/${name}`));
    }
  }
  const result = resolveComposition(config(blocks), manifests);
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.composition.bindings.length).toBe(count - 1);
  }
}, 5000);

test("composition reports one circle for a connected group with two subcircles", () => {
  const twoPeer = (id: string, slots: string[]): BlockManifest =>
    manifest(
      id,
      slots.map((slot) => ({
        slot,
        interface: "forge.peer@1",
        optional: true,
      })),
      [{ interface: "forge.peer@1.0.0", noun: "peer" }],
    );
  const link = (name: string, targets: string[]) => ({
    source: { path: name },
    bind: Object.fromEntries(targets.map((t) => [t, t])),
  });
  const manifests = new Map([
    ["a", twoPeer("test/a", ["b", "c"])],
    ["b", twoPeer("test/b", ["a"])],
    ["c", twoPeer("test/c", ["d"])],
    ["d", twoPeer("test/d", ["c", "e"])],
    ["e", twoPeer("test/e", ["a"])],
  ]);
  const result = resolveComposition(
    config({
      a: link("a", ["b", "c"]),
      b: link("b", ["a"]),
      c: link("c", ["d"]),
      d: link("d", ["c", "e"]),
      e: link("e", ["a"]),
    }),
    manifests,
  );
  const errors = errorsOf(result);
  expect(errors.map((e) => e.code)).toEqual(["INPUT_INVALID"]);
  expect(errors[0]?.message).toContain("a -> b -> a");
}, 5000);
