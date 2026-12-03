import { expect, test } from "bun:test";
import {
  inventoryDependencies,
  type DependencyTree,
  type DependencyUncertainty,
} from "../../tools/ci/affected-dependencies.ts";

function tree(
  files: Record<string, string>,
  runtimeLoads: DependencyTree["runtimeLoads"] = [],
): DependencyTree {
  return {
    paths: Object.keys(files),
    readFile: (path) => files[path],
    runtimeLoads,
  };
}

test("walks source, built aliases, literal dynamic imports and fixture reads", async () => {
  const snapshot = tree({
    "package.json": JSON.stringify({
      name: "fixture",
      imports: {
        "#built-value": {
          types: "./src/value.ts",
          default: "./dist/src/value.js",
        },
      },
      exports: { "./barrel": "./dist/src/barrel.js" },
    }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: { paths: { "@data/*": ["./src/*"] } },
    }),
    "src/value.ts": "export const value = 1;",
    "src/barrel.ts": 'export { value } from "#built-value";',
    "src/lazy.mts": 'export { value } from "@data/value";',
    "test/input.json": "{}",
    "test/direct.test.ts": [
      'import { readFileSync as read } from "node:fs";',
      'import { value } from "fixture/barrel";',
      'import("../dist/src/lazy.mjs");',
      'read(new URL("./input.json", import.meta.url));',
      'void "import(unknown)";',
    ].join("\n"),
    "hub/test/indirect.test.ts": 'import "../../test/direct.test.js";',
  });

  const graph = await inventoryDependencies(snapshot, snapshot);

  expect(graph.uncertainties).toEqual([]);
  expect(graph.reverseConsumers.get("src/value.ts")).toEqual([
    "src/barrel.ts",
    "src/lazy.mts",
  ]);
  expect(graph.consumersOf(["src/value.ts", "test/input.json"])).toEqual({
    consumers: [
      "hub/test/indirect.test.ts",
      "src/barrel.ts",
      "src/lazy.mts",
      "test/direct.test.ts",
    ],
    unknownPaths: [],
  });
}, 10_000);

test("keeps transitive consumers and declarations that exist only in the base tree", async () => {
  const base = tree(
    {
      "src/removed.ts": 'import "./cycle.js";',
      "src/cycle.ts": 'import "./removed.js";',
      "test/base-only.test.ts": 'import "../src/removed.ts";',
      "test/current.test.ts": 'import "./base-only.test.js";',
      "fixtures/runtime.json": "{}",
    },
    [
      {
        consumer: "test/base-only.test.ts",
        dependency: "fixtures/runtime.json",
      },
    ],
  );
  const tested = tree({ "test/current.test.ts": "export {};" });

  const graph = await inventoryDependencies(base, tested);

  expect(graph.uncertainties).toEqual([]);
  expect(
    graph.consumersOf(["fixtures/runtime.json", "src/removed.ts"]),
  ).toEqual({
    consumers: [
      "src/cycle.ts",
      "test/base-only.test.ts",
      "test/current.test.ts",
    ],
    unknownPaths: [],
  });
}, 10_000);

test("reports unsupported loaders, missing inputs and unavailable source separately", async () => {
  const base = tree({ "test/consumer.test.ts": "export {};" });
  const tested = tree(
    {
      "test/consumer.test.ts": [
        'import { readFileSync as read } from "node:fs";',
        'import { createRequire as makeLoader } from "node:module";',
        "makeLoader(import.meta.url);",
        'import missing from "../src/missing.js";',
        "const name = process.argv[2];",
        "import(name);",
        "read(name);",
        "require.resolve(name);",
        'read("test/missing.json");',
      ].join("\n"),
      "src/unreadable.ts": "",
    },
    [
      {
        consumer: "test/consumer.test.ts",
        dependency: "fixtures/missing.json",
      },
    ],
  );
  const graph = await inventoryDependencies(base, {
    ...tested,
    readFile: (path) =>
      path === "src/unreadable.ts" ? undefined : tested.readFile(path),
  });

  expect(
    graph.uncertainties.map(({ tree, file, reason }) => [tree, file, reason]),
  ).toEqual([
    ["tested", "src/unreadable.ts", "missing-source"],
    ["tested", "test/consumer.test.ts", "missing-runtime-input"],
    ["tested", "test/consumer.test.ts", "nonliteral-asset"],
    ["tested", "test/consumer.test.ts", "nonliteral-module"],
    ["tested", "test/consumer.test.ts", "nonliteral-module"],
    ["tested", "test/consumer.test.ts", "unresolved-asset"],
    ["tested", "test/consumer.test.ts", "unresolved-module"],
    ["tested", "test/consumer.test.ts", "unsupported-loader"],
  ]);
  expect(graph.consumersOf(["absent.ts"])).toEqual({
    consumers: [],
    unknownPaths: ["absent.ts"],
  });
}, 10_000);

test("flags fixture readers that escape direct calls", async () => {
  const base = tree({ "test/reader.test.ts": "export {};" });
  const tested = tree({
    "fixtures/input.json": "{}",
    "test/reader.test.ts": [
      'import * as fs from "node:fs";',
      "const read = fs.readFileSync;",
      'read("fixtures/input.json");',
      "let assigned: typeof fs.readFileSync;",
      "assigned = fs.readFileSync;",
      "const { readFileSync: destructured } = fs;",
      'const forward = (reader: typeof fs.readFileSync) => reader("fixtures/input.json");',
      "forward(fs.readFileSync);",
    ].join("\n"),
  });

  const graph = await inventoryDependencies(base, tested);

  expect(graph.uncertainties).toEqual(
    Array.from({ length: 4 }, () => ({
      tree: "tested",
      file: "test/reader.test.ts",
      reason: "unsupported-loader",
    })),
  );
}, 10_000);

test("flags descriptor reads for a fixture removed from the tested tree", async () => {
  const file = "test/descriptor.test.ts";
  const base = tree({
    "fixtures/config.json": "{}",
    [file]: [
      'import { openSync as open, readSync, closeSync } from "node:fs";',
      'const fd = open("fixtures/config.json", "r");',
      "readSync(fd, Buffer.alloc(1));",
      "closeSync(fd);",
    ].join("\n"),
  });
  const tested = tree({ [file]: "export {};" });
  const graph = await inventoryDependencies(base, tested);

  expect(graph.consumersOf(["fixtures/config.json"]).unknownPaths).toEqual([]);
  const fallback: DependencyUncertainty = {
    tree: "base",
    file,
    reason: "unsupported-loader",
  };
  expect(graph.uncertainties).toEqual([fallback, fallback]);
}, 10_000);

test("flags synchronous and asynchronous directory enumeration across child changes", async () => {
  const file = "test/directory.test.ts";
  const source = [
    'import { readdirSync as listSync } from "node:fs";',
    'import { readdir as list } from "node:fs/promises";',
    'import { join } from "node:path";',
    'listSync(join(import.meta.dirname, "../fixtures"));',
    'await list("fixtures");',
  ].join("\n");
  const base = tree({ [file]: source, "fixtures/old.json": "{}" });
  const tested = tree({ [file]: source, "fixtures/new.json": "{}" });
  const graph = await inventoryDependencies(base, tested);

  expect(
    graph.consumersOf(["fixtures/old.json", "fixtures/new.json"]).unknownPaths,
  ).toEqual([]);
  const baseFallback: DependencyUncertainty = {
    tree: "base",
    file,
    reason: "unsupported-loader",
  };
  const testedFallback: DependencyUncertainty = {
    ...baseFallback,
    tree: "tested",
  };
  expect(graph.uncertainties).toEqual([
    baseFallback,
    baseFallback,
    testedFallback,
    testedFallback,
  ]);
}, 10_000);

test("flags cwd changes before literal and process.cwd fixture reads", async () => {
  const literal = "test/cwd-literal.test.ts";
  const joined = "test/cwd-joined.test.ts";
  const base = tree({ [literal]: "export {};", [joined]: "export {};" });
  const tested = tree({
    "fixtures/settings.json": '{"tree":"root"}',
    "hub/fixtures/settings.json": '{"tree":"hub"}',
    [literal]: [
      'import { readFileSync } from "node:fs";',
      'process.chdir("hub");',
      'readFileSync("fixtures/settings.json");',
    ].join("\n"),
    [joined]: [
      'import { readFileSync } from "node:fs";',
      'import { chdir as enter } from "node:process";',
      'import { join } from "node:path";',
      'enter("hub");',
      'readFileSync(join(process.cwd(), "fixtures/settings.json"));',
    ].join("\n"),
  });
  const graph = await inventoryDependencies(base, tested);

  expect(graph.uncertainties).toEqual([
    { tree: "tested", file: joined, reason: "unsupported-loader" },
    { tree: "tested", file: literal, reason: "unsupported-loader" },
  ]);
}, 10_000);
