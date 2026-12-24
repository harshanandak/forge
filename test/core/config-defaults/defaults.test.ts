import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import checkSchema from "../../../src/blocks/check/schemas/config.json" with { type: "json" };
import { validateWithSchema } from "../../../src/contract/schema.ts";
import { resolveLayers } from "../../../src/core/config/layers.ts";
import { schemaDefaults } from "../../../src/core/config/short.ts";
import { type Fixture, makeProject } from "../l4-config/lib/project.ts";

setDefaultTimeout(30_000);

const detected = (key: string, value: unknown) => ({
  key: `/blocks/check/config/${key}`,
  value,
  origin: { detector: "project.detect", file: "package.json" },
});
const npmTest = detected("commands/test", "npm test");

const open: Fixture[] = [];
afterEach(() => {
  for (const made of open.splice(0)) made.cleanup();
});
/** A project whose config file holds `text`, with forge/check's real schema. */
function project(text: string, detections: unknown[] = []): Fixture {
  const p = makeProject({
    detections: () => detections,
    configSchema: (_name, source) =>
      "builtin" in source && source.builtin === "forge/check"
        ? checkSchema
        : undefined,
  });
  open.push(p);
  mkdirSync(join(p.root, ".forge"));
  writeFileSync(join(p.root, ".forge/config.yaml"), text);
  return p;
}
const blocks = (p: Fixture) =>
  p.config.show().effective.blocks as Record<
    string,
    { config: Record<string, unknown> }
  >;

test("a short-form check with only commands runs with every other key from its schema", () => {
  const p = project("blocks:\n  check:\n    commands:\n      test: npm test\n");
  const config = blocks(p).check!.config;
  expect(config).toMatchObject({
    commands: { test: "npm test" },
    timeoutMs: 600000,
    report: "auto",
  });
  expect(validateWithSchema(checkSchema, config)).toEqual([]);
  expect(p.config.show().instances).toEqual([
    { name: "check", source: { builtin: "forge/check" }, enabled: true },
  ]);
});

test("default < derived < project file", () => {
  const detections = [
    npmTest,
    detected("timeoutMs", 5),
    detected("maxInputBytes", 6),
  ];
  const p = project("blocks:\n  check:\n    timeoutMs: 7\n", detections);
  expect(blocks(p).check!.config).toMatchObject({
    commands: { test: "npm test" },
    timeoutMs: 7,
    maxInputBytes: 6,
    report: "auto",
  });
});

test("forge/check has a default, within its bounds, for every key but commands", () => {
  const defaults = Object.fromEntries(
    schemaDefaults(checkSchema).map((d) => [d.key, d.value]),
  );
  expect(Object.keys(defaults).sort()).toEqual(
    Object.keys(checkSchema.properties)
      .filter((k) => k !== "commands")
      .sort(),
  );
  expect(
    validateWithSchema(checkSchema, { ...defaults, commands: { t: "x" } }),
  ).toEqual([]);
});

test("an explicit empty object wins over an object default", () => {
  const document = {
    schemaVersion: "forge.config/1",
    blocks: { hello: { config: { style: {} } } },
  };
  const style = ["blocks", "hello", "config", "style"];
  const layers = resolveLayers(
    { entries: [], ignored: [] },
    document,
    [],
    [{ segments: style, value: { loud: true } }],
  );
  expect(layers.effective).toEqual({ blocks: document.blocks });
  expect(layers.entries.find((e) => e.layer === "default")?.active).toBe(false);
});

test("with check on and its commands detected, an unrelated edit succeeds", () => {
  const p = project("blocks:\n  check: {}\n", [npmTest]);
  const edit = p.config.apply({
    patch: [{ op: "set", path: "check.stopOnFailure", value: false }],
    expectRevision: p.config.show().revision,
  });
  expect(edit.changes).not.toEqual([]);
  expect(blocks(p).check!.config).toMatchObject({
    stopOnFailure: false,
    commands: { test: "npm test" },
  });
});

test("explain names each value's source, including a short name's implied source", () => {
  const p = project("blocks:\n  check:\n    timeoutMs: 9\n", [npmTest]);
  const source = (path: string) => p.config.explain({ path }).source;
  expect([
    source("check.report"),
    source("check.commands.test"),
    source("check.timeoutMs"),
  ]).toEqual(["default", "derived", "project"]);
  expect(p.config.explain({ path: "/blocks/check/source" })).toMatchObject({
    value: { builtin: "forge/check" },
    source: "default",
  });
  p.templates.importTemplate({
    template: "forge/starter",
    expectRevision: p.config.show().revision,
  });
  expect(source("/blocks/work/source")).toBe("template");
});

test.each([
  ["omitted", "", "default"],
  ["explicit", "    source: { builtin: forge/check }\n", "project"],
] as const)(
  "explain agrees with show for an %s built-in source",
  (_kind, source, layer) => {
    const p = project(
      `schemaVersion: forge.config/1\nblocks:\n  check:\n${source}    config:\n      timeoutMs: 9\n`,
    );
    const show = p.config.show();
    expect(show.valid).toBe(true);
    const values = show.values.filter(
      (entry) => entry.active && entry.pointer.startsWith("/blocks/check/"),
    );
    for (const expected of [
      {
        pointer: "/blocks/check/source",
        value: { builtin: "forge/check" },
        layer,
        active: true,
      },
      {
        pointer: "/blocks/check/config/report",
        value: "auto",
        layer: "default",
        active: true,
      },
      {
        pointer: "/blocks/check/config/timeoutMs",
        value: 9,
        layer: "project",
        active: true,
      },
    ] as const)
      expect(values).toContainEqual(expected);
    for (const entry of values) {
      const explained = p.config.explain({ path: entry.pointer });
      expect(explained).toMatchObject({
        pointer: entry.pointer,
        set: true,
        value: entry.value,
        layer: entry.layer,
        source: entry.layer,
      });
      expect(explained.entries).toContainEqual(entry);
    }
  },
);

test("short form: use: is a relative path or a package, other keys are config, absolute paths are refused", () => {
  const p = project(
    "blocks:\n  hello:\n    use: ./blocks/hello\n    greeting: hi\n  lint:\n    use: '@acme/lint'\n  far:\n    use: /opt/far\n",
  );
  const show = p.config.show();
  expect(show.instances.map((i) => i.source)).toEqual([
    { path: "./blocks/hello" },
    { package: "@acme/lint" },
  ]);
  expect(p.config.explain({ path: "hello.greeting" }).value).toBe("hi");
  expect(show.excluded).toEqual([
    {
      pointer: "/blocks/far",
      problems: [
        '.forge/config.yaml: blocks.far.use: must be a path relative to the project, like ./blocks/far; got "/opt/far". Fix: set blocks.far.use to a value that must be a path relative to the project, like ./blocks/far.',
      ],
    },
  ]);
});

test("explain reports the covering active entry for object default leaves and project sources, and no owner for unset or mixed-layer paths", () => {
  const styleSchema = {
    type: "object",
    properties: {
      style: {
        type: "object",
        default: { nested: { line: 80, tab: 2 }, keep: true },
        properties: {
          nested: {
            type: "object",
            properties: {
              line: { type: "integer" },
              tab: { type: "integer" },
            },
          },
          keep: { type: "boolean" },
        },
      },
    },
  };
  const p = makeProject({
    configSchema: (_name, source) =>
      "builtin" in source && source.builtin === "forge/check"
        ? styleSchema
        : undefined,
  });
  open.push(p);
  mkdirSync(join(p.root, ".forge"));
  writeFileSync(
    join(p.root, ".forge/config.yaml"),
    "schemaVersion: forge.config/1\nblocks:\n  check:\n    source: { builtin: forge/check }\n    config:\n      style:\n        nested:\n          tab: 4\n",
  );
  expect(
    p.config.explain({ path: "/blocks/check/config/style/nested/line" }),
  ).toMatchObject({
    set: true,
    value: 80,
    layer: "default",
    source: "default",
  });
  expect(
    p.config.explain({ path: "/blocks/check/config/style/keep" }),
  ).toMatchObject({
    set: true,
    value: true,
    layer: "default",
    source: "default",
  });
  expect(
    p.config.explain({ path: "/blocks/check/config/style/nested/tab" }),
  ).toMatchObject({
    set: true,
    value: 4,
    layer: "project",
    source: "project",
  });
  expect(
    p.config.explain({ path: "/blocks/check/config/style/nested" }),
  ).toMatchObject({
    set: true,
    value: { line: 80, tab: 4 },
    layer: null,
    source: null,
  });
  expect(
    p.config.explain({ path: "/blocks/check/config/style/missing" }),
  ).toMatchObject({
    set: false,
    value: null,
    layer: null,
    source: null,
  });
  expect(
    p.config.explain({ path: "/blocks/check/source/builtin" }),
  ).toMatchObject({
    set: true,
    value: "forge/check",
    layer: "project",
    source: "project",
  });
});

test("a child set after its parent was set to null keeps the schema defaults beside it", () => {
  const p = makeProject({
    configSchema: (_name, source) =>
      "builtin" in source && source.builtin === "forge/check"
        ? {
            type: "object",
            properties: {
              timeoutMs: { type: "integer", default: 5000 },
              report: { type: "string" },
            },
          }
        : undefined,
  });
  open.push(p);
  mkdirSync(join(p.root, ".forge"));
  writeFileSync(
    join(p.root, ".forge/config.yaml"),
    "schemaVersion: forge.config/1\nblocks:\n  check:\n    source: { builtin: forge/check }\n",
  );
  const shown = p.config.show({
    invocation: [
      { op: "set", path: "/blocks/check/config", value: null },
      { op: "set", path: "check.report", value: "auto" },
    ],
  });
  expect(shown.effective).toMatchObject({
    blocks: { check: { config: { timeoutMs: 5000, report: "auto" } } },
  });
  const active = (pointer: string) =>
    shown.values.find((entry) => entry.pointer === pointer)?.active;
  expect(active("/blocks/check/config")).toBe(false);
  expect(active("/blocks/check/config/timeoutMs")).toBe(true);
  expect(active("/blocks/check/config/report")).toBe(true);
});
