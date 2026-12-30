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
  const paths = Object.keys(files);
  return { paths, readFile: (path) => files[path], runtimeLoads };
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
    "test/bun.test.ts": 'await Bun.file("test/input.json").text();',
    "test/direct.test.ts": [
      'import { readFileSync as read } from "node:fs";',
      'import { value } from "fixture/barrel";',
      'import("../dist/src/lazy.mjs");',
      'read(new URL("./input.json", import.meta.url));',
      'void "import(unknown)";',
    ].join("\n"),
    "extra/test/indirect.test.ts": 'import "../../test/direct.test.js";',
  });

  const graph = await inventoryDependencies(snapshot, snapshot);

  expect(graph.uncertainties).toEqual([]);
  expect(graph.reverseConsumers.get("src/value.ts")).toEqual([
    "src/barrel.ts",
    "src/lazy.mts",
  ]);
  expect(graph.consumersOf(["src/value.ts", "test/input.json"])).toEqual({
    consumers: [
      "extra/test/indirect.test.ts",
      "src/barrel.ts",
      "src/lazy.mts",
      "test/bun.test.ts",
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
        'require.resolve("./fixture.cjs", { paths: [__dirname + "/cases"] });',
        'const join = () => import.meta.dirname + "/other.json"; read(join(import.meta.dirname, "input.json"));',
        'read("test/missing.json");',
      ].join("\n"),
      "src/unreadable.ts": "",
      "test/input.json": "{}",
      "test/other.json": "{}",
      "test/fixture.cjs": "module.exports = 1;",
      "test/cases/fixture.cjs": "module.exports = 2;",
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
    ["tested", "test/consumer.test.ts", "nonliteral-asset"],
    ["tested", "test/consumer.test.ts", "nonliteral-module"],
    ["tested", "test/consumer.test.ts", "nonliteral-module"],
    ["tested", "test/consumer.test.ts", "unresolved-asset"],
    ["tested", "test/consumer.test.ts", "unresolved-module"],
    ["tested", "test/consumer.test.ts", "unsupported-loader"],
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
      "function getReader() { return fs.readFileSync; }",
      "const getSyncReader = () => fs.readFileSync;",
    ].join("\n"),
  });

  const graph = await inventoryDependencies(base, tested);

  expect(graph.uncertainties).toEqual(
    Array.from({ length: 6 }, () => ({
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
    "extra/fixtures/settings.json": '{"tree":"extra"}',
    [literal]: [
      'import { readFileSync } from "node:fs";',
      'process.chdir("extra");',
      'readFileSync("fixtures/settings.json");',
    ].join("\n"),
    [joined]: [
      'import { readFileSync } from "node:fs";',
      'import { chdir as enter } from "node:process";',
      'import { join } from "node:path";',
      'enter("extra");',
      'readFileSync(join(process.cwd(), "fixtures/settings.json"));',
    ].join("\n"),
  });
  const graph = await inventoryDependencies(base, tested);

  expect(graph.uncertainties).toEqual([
    { tree: "tested", file: joined, reason: "nonliteral-asset" },
    { tree: "tested", file: joined, reason: "unsupported-loader" },
    { tree: "tested", file: literal, reason: "unsupported-loader" },
  ]);
}, 10_000);

const noConsumers = tree({ "src/unchanged.ts": "export {};" });

test("tracks the configuration inputs of supported aliases", async () => {
  const snapshot = (name: string) =>
    tree({
      "package.json": JSON.stringify({
        name: "fixture",
        imports: { "#entry": "./src/" + name + ".ts" },
        exports: { "./entry": "./src/" + name + ".ts" },
      }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: { paths: { "@entry": ["./src/" + name + ".ts"] } },
      }),
      "src/a.ts": "export {};",
      "src/b.ts": "export {};",
      "test/package-export.ts": 'import "fixture/entry";',
      "test/package-import.ts": 'import "#entry";',
      "test/path.ts": 'import "@entry";',
    });
  const graph = await inventoryDependencies(snapshot("a"), snapshot("b"));

  expect(graph.uncertainties).toEqual([]);
  expect(graph.consumersOf(["tsconfig.json"]).consumers).toContain(
    "test/path.ts",
  );
  expect(graph.consumersOf(["package.json"]).consumers).toEqual([
    "test/package-export.ts",
    "test/package-import.ts",
  ]);
}, 10_000);

for (const [api, module, operation] of [
  ["existsSync", "fs", 'probe("fixtures/input.json");'],
  ["statSync", "fs", 'probe("fixtures/input.json");'],
  ["access", "fs/promises", 'await probe("fixtures/input.json");'],
  [
    "open",
    "fs/promises",
    'await (await probe("fixtures/input.json", "r")).read(Buffer.alloc(1));',
  ],
  [
    "opendir",
    "fs/promises",
    'for await (const entry of await probe("fixtures")) void entry;',
  ],
  ["opendirSync", "fs", 'await probe("fixtures").read();'],
] as const)
  test(`reports unsupported filesystem access through ${api}`, async () => {
    const file = "test/probe.ts";
    const base = tree({ [file]: "export {};", "fixtures/input.json": "{}" });
    const tested = tree({
      [file]: `import { ${api} as probe } from "node:${module}"; ${operation}`,
      "fixtures/next.json": "{}",
    });
    const graph = await inventoryDependencies(base, tested);
    expect(graph.uncertainties).toContainEqual({
      tree: "tested",
      file,
      reason: "unsupported-loader",
    });
  }, 10_000);

test("keeps JSON and ESM candidates for extensionless imports", async () => {
  const graph = await inventoryDependencies(
    noConsumers,
    tree({
      "src/data.json": "{}",
      "src/explicit.ts": 'import "./data.js";',
      "src/task.mts": "export {};",
      "src/task/index.ts": "export {};",
      "src/other/index.mts": "export {};",
      "src/reader.ts": 'import "./data"; import "./task"; import "./other";',
    }),
  );
  const paths = ["data.json", "other/index.mts", "task.mts", "task/index.ts"];
  for (const path of paths)
    expect(graph.reverseConsumers.get(`src/${path}`)).toEqual([
      "src/reader.ts",
    ]);
  expect(graph.uncertainties).toEqual([
    { tree: "tested", file: "src/explicit.ts", reason: "unresolved-module" },
  ]);
}, 10_000);

test("retains runtime targets when a conditional declaration is missing", async () => {
  const graph = await inventoryDependencies(
    noConsumers,
    tree({
      "package.json": JSON.stringify({
        name: "fixture",
        exports: {
          ".": {
            types: "./dist/src/runtime.d.ts",
            default: "./dist/src/runtime.js",
          },
          "./partial": {
            types: "./dist/src/absent.d.ts",
            default: "./dist/src/runtime.js",
          },
        },
      }),
      "src/runtime.ts": "export {};",
      "test/full.ts": 'import "fixture";',
      "test/partial.ts": 'import "fixture/partial";',
    }),
  );
  expect(graph.reverseConsumers.get("src/runtime.ts")).toEqual([
    "test/full.ts",
    "test/partial.ts",
  ]);
  expect(graph.uncertainties).toEqual([
    { tree: "tested", file: "test/partial.ts", reason: "unresolved-module" },
  ]);
}, 10_000);

test("flags reader value re-exports and ignores erased types", async () => {
  const graph = await inventoryDependencies(
    noConsumers,
    tree({
      "src/default.ts":
        'import { readFileSync as read } from "node:fs"; export default read;',
      "src/local.ts":
        'import { readFileSync as read } from "node:fs"; export { read as loadFixture };',
      "src/named.ts": 'export { readFileSync as readFixture } from "node:fs";',
      "src/namespace.ts": 'export * as files from "node:fs/promises";',
      "src/star.ts": 'export * from "node:fs";',
      "src/types.ts":
        'import { readFileSync as read } from "node:fs"; export type { read }; export { type read }; export type * from "node:fs"; export { type readFileSync, constants } from "node:fs";',
      "test/local.ts":
        'import { loadFixture } from "../src/local.js"; loadFixture("fixtures/input.json");',
      "test/default.ts":
        'import load from "../src/default.js"; load("fixtures/input.json");',
    }),
  );
  expect(graph.uncertainties.map(({ file, reason }) => [file, reason])).toEqual(
    [
      ["src/default.ts", "unsupported-loader"],
      ["src/local.ts", "unsupported-loader"],
      ["src/named.ts", "unsupported-loader"],
      ["src/namespace.ts", "unsupported-loader"],
      ["src/star.ts", "unsupported-loader"],
    ],
  );
}, 10_000);

for (const [api, source] of [
  [
    "Bun.Glob",
    'export const inputs = [...new Bun.Glob("fixtures/*.json").scanSync(".")];',
  ],
  [
    "fs.readlinkSync",
    'import { readlinkSync as readLink } from "node:fs"; readLink("fixtures/input.json");',
  ],
  [
    "fs.promises.readlink",
    'import { promises as fs } from "node:fs"; await fs.readlink("fixtures/input.json");',
  ],
  [
    "CommonJS filesystem acquisition",
    'const fs = require("node:fs"); fs.statfsSync("fixtures");',
  ],
] as const) {
  test(`reports uncertainty for unmodelled ${api} discovery`, async () => {
    const file = "test/discovery.ts";
    const graph = await inventoryDependencies(
      tree({ [file]: source, "fixtures/input.json": "{}" }),
      tree({ [file]: source }),
    );
    expect(graph.consumersOf(["fixtures/input.json"]).unknownPaths).toEqual([]);
    expect(graph.uncertainties).toEqual([
      { tree: "base", file, reason: "unsupported-loader" },
      { tree: "tested", file, reason: "unsupported-loader" },
    ]);
  }, 10_000);
}

test("scans repository names inherited by ordinary JavaScript objects", async () => {
  const target = "src/constructor/__proto__/toString.ts";
  const graph = await inventoryDependencies(
    noConsumers,
    tree({
      [target]: "export {};",
      "test/reader.ts": 'import "../src/constructor/__proto__/toString.ts";',
    }),
  );
  expect(graph.uncertainties).toEqual([]);
  expect(graph.reverseConsumers.get(target)).toEqual(["test/reader.ts"]);
}, 10_000);

test("resolves calls through runtime-transparent callee wrappers", async () => {
  const fixture = "fixtures/input.json";
  const callees = {
    "test/angle.ts": "(<typeof read>read)",
    "test/asserted.ts": "(fs.readFileSync as typeof read)",
    "test/non-null.ts": "(read!)",
    "test/parenthesized.ts": "(read)",
    "test/satisfies.ts": "(read satisfies typeof read)",
  };
  const graph = await inventoryDependencies(
    noConsumers,
    tree({
      ...Object.fromEntries(
        Object.entries(callees).map(([file, callee]) => [
          file,
          `import { readFileSync as read } from "node:fs"; import * as fs from "node:fs"; ${callee}("${fixture}");`,
        ]),
      ),
      [fixture]: "{}",
    }),
  );
  expect(graph.uncertainties).toEqual([]);
  expect(graph.reverseConsumers.get(fixture)).toEqual(Object.keys(callees));
}, 10_000);

test("reports reader references used as values inside runtime expressions", async () => {
  const readers = {
    "src/object.ts": "const obj = { nested: { read } };",
    "src/array.ts": "accept([true ? fs.readFileSync : undefined]);",
    "src/default.ts": "export default { read: (read as typeof read) };",
    "src/parameter.ts": "function open(load = fs.readFileSync) {}",
    "src/constructor.ts": "new Reader({ read });",
    "src/extends.ts": "class Reader extends make(read) {}",
  };
  const tested = tree({
    ...Object.fromEntries(
      Object.entries(readers).map(([file, code]) => [
        file,
        'import { readFileSync as read } from "node:fs"; import * as fs from "node:fs"; ' +
          code,
      ]),
    ),
    "src/types.ts":
      'import { readFileSync as read } from "node:fs"; type Signature = typeof read; const obj = { read: 1 }; interface Constraint extends Target<typeof read> {} class Reader implements Target<typeof read> {}',
  });
  const graph = await inventoryDependencies(noConsumers, tested);

  expect(graph.uncertainties).toEqual(
    Object.keys(readers)
      .sort()
      .map((file) => ({ tree: "tested", file, reason: "unsupported-loader" })),
  );
}, 10_000);

test("requires a proven URL constructor for module-relative asset paths", async () => {
  const fixture = "test/input.json";
  const other = "test/actual.json";
  const expression = 'new URL("./input.json", import.meta.url)';
  const graph = await inventoryDependencies(
    noConsumers,
    tree({
      [fixture]: "{}",
      [other]: "{}",
      "test/global.ts": `import type { Alternate as URL } from "./url.ts"; void ${expression};`,
      "test/heritage.ts": `class Reader extends (() => { class URL {} return ${expression}; })() {}`,
      "test/imported.ts": `import { Alternate as URL } from "./url.ts"; void ${expression};`,
      "test/parameter.ts": `function load({ URL }) { return ${expression}; }`,
      "test/local.ts": `const URL = class { path = "./actual.json"; }; void ${expression};`,
      "test/reader.ts": `import { readFileSync as read } from "node:fs"; function load(URL) { return read(${expression}); }`,
      "test/url.ts": 'export class Alternate { path = "./actual.json"; }',
    }),
  );
  expect([...new Set(graph.uncertainties.map(({ file }) => file))]).toEqual([
    "test/heritage.ts",
    "test/imported.ts",
    "test/local.ts",
    "test/parameter.ts",
    "test/reader.ts",
  ]);
  expect(graph.reverseConsumers.get(fixture)).toEqual(["test/global.ts"]);
}, 10_000);

test("keeps absolute alias targets uncertain despite repository decoys", async () => {
  const graph = await inventoryDependencies(
    noConsumers,
    tree({
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          baseUrl: "./project",
          paths: {
            "@entry/*": ["/outside/*", "./valid/*"],
            "@windows": ["C:/outside/entry.ts", "./valid/entry.ts"],
          },
        },
      }),
      "project/outside/entry.ts": "export {};",
      "project/valid/entry.ts": "export {};",
      "test/posix.ts": 'import "@entry/entry";',
      "test/windows.ts": 'import "@windows";',
    }),
  );
  expect(graph.uncertainties).toEqual([
    { tree: "tested", file: "test/posix.ts", reason: "unresolved-module" },
    { tree: "tested", file: "test/windows.ts", reason: "unresolved-module" },
  ]);
  expect(
    graph.reverseConsumers.get("project/outside/entry.ts"),
  ).toBeUndefined();
  expect(graph.reverseConsumers.get("project/valid/entry.ts")).toEqual([
    "test/posix.ts",
    "test/windows.ts",
  ]);
}, 10_000);

test("selects the full source suite when a known fixture has an uncertain consumer", async () => {
  const { selectAffectedSourceFiles } =
    await import("../../tools/ci/affected-selection.ts");
  const fixture = "fixtures/input.json";
  const file = "test/reader.test.ts";
  const files = [file, "test/unrelated.test.ts"];
  const snapshot = (source: string) =>
    tree({
      "bun.lock": "{}",
      [fixture]: "{}",
      [file]: 'import { readFileSync as read } from "node:fs"; ' + source,
      "test/unrelated.test.ts": "export {};",
    });
  const base = snapshot('read("fixtures/input.json");');
  const clean = await inventoryDependencies(base, base);
  const uncertain = await inventoryDependencies(
    base,
    snapshot("read(process.argv[2]);"),
  );
  expect(uncertain.consumersOf([fixture])).toEqual(
    clean.consumersOf([fixture]),
  );
  expect(selectAffectedSourceFiles(files, [fixture], clean)).toEqual([file]);
  const mixed = [fixture, "bun.lock"];
  expect(clean.consumersOf(mixed)).toEqual({
    consumers: [file],
    unknownPaths: [],
  });
  expect(selectAffectedSourceFiles(files, mixed, clean)).toEqual(files);
  expect(selectAffectedSourceFiles(files, [fixture], uncertain)).toEqual(files);
}, 10_000);

test("selects the full suite for shared configuration even when aliases have consumers", async () => {
  const { selectAffectedSourceFiles } =
    await import("../../tools/ci/affected-selection.ts");
  const alias = "test/alias.test.ts";
  const relative = "test/relative.test.ts";
  const files = [alias, relative];
  const snapshot = (type: string) =>
    tree({
      "package.json": JSON.stringify({
        type,
        imports: { "#value": "./src/value.js" },
      }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: { paths: { "@value": ["./src/value.js"] } },
      }),
      "src/value.js": "export const value = 1;",
      [alias]: 'import "#value"; import "@value";',
      [relative]: 'import "../src/value.js";',
    });
  const graph = await inventoryDependencies(
    snapshot("commonjs"),
    snapshot("module"),
  );
  expect(graph.uncertainties).toEqual([]);
  for (const config of ["package.json", "tsconfig.json"]) {
    expect(graph.consumersOf([config])).toEqual({
      consumers: [alias],
      unknownPaths: [],
    });
    expect(selectAffectedSourceFiles(files, [config], graph)).toEqual(files);
  }
}, 10_000);

test("indirect module loader use forces full source selection", async () => {
  const { selectAffectedSourceFiles } =
    await import("../../tools/ci/affected-selection.ts");
  const dependency = "src/value.cjs";
  const indirect = "test/indirect.test.ts";
  const direct = "test/direct.test.ts";
  const files = [indirect, direct];
  const snapshot = (expression: string) =>
    tree({
      [dependency]: "module.exports = 1;",
      [indirect]: expression,
      [direct]:
        'require("../src/value.cjs"); require.resolve("../src/value.cjs");',
    });
  const clean = await inventoryDependencies(
    noConsumers,
    snapshot("export {};"),
  );
  expect(clean.uncertainties).toEqual([]);
  expect(selectAffectedSourceFiles(files, [dependency], clean)).toEqual([
    direct,
  ]);
  for (const expression of [
    'require.call(null, "../src/value.cjs");',
    'require.apply(null, ["../src/value.cjs"]);',
    'require.bind(null)("../src/value.cjs");',
    'Reflect.apply(require, null, ["../src/value.cjs"]);',
    'module.require.call(module, "../src/value.cjs");',
    "const method = require[process.argv[2]];",
    "const resolver = import.meta.resolve.bind(null);",
  ]) {
    const graph = await inventoryDependencies(
      noConsumers,
      snapshot(expression),
    );
    expect(selectAffectedSourceFiles(files, [dependency], graph)).toEqual(
      files,
    );
    expect(graph.uncertainties, expression).toContainEqual({
      tree: "tested",
      file: indirect,
      reason: "unsupported-loader",
    });
  }
}, 10_000);

test("a registered block selects callers even without a type import", async () => {
  const registration = await Bun.file(
    "test/structure/fixtures/registration.txt",
  ).text();
  const snapshot = tree({
    "src/registration.ts": registration.replace(
      '"./blocks/check/host.ts", import.meta.url',
      '"./blocks/example/host.ts", import.meta.url',
    ),
    "src/contract/failure.ts": "",
    "src/blocks/check/host.ts": "",
    "src/blocks/example/host.ts": "",
    "test/caller.test.ts": 'import "../src/registration.ts";',
  });
  const graph = await inventoryDependencies(snapshot, snapshot);
  expect(graph.uncertainties).toEqual([]);
  expect(graph.consumersOf(["src/blocks/example/host.ts"]).consumers).toContain(
    "test/caller.test.ts",
  );
}, 5000);

for (const extra of ["load(other);", "process.dlopen(module, path);"])
  test(
    "registration keeps affected selection uncertain for " + extra,
    async () => {
      const registration = await Bun.file(
        "test/structure/fixtures/registration.txt",
      ).text();
      const snapshot = tree({
        "src/registration.ts": registration + extra,
        "src/contract/failure.ts": "",
        "src/blocks/check/host.ts": "",
      });
      const graph = await inventoryDependencies(snapshot, snapshot);
      expect(graph.uncertainties.map(({ reason }) => reason)).toContain(
        "unsupported-loader",
      );
    },
    5000,
  );
