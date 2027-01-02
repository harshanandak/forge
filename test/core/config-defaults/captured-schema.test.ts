import { expect, setDefaultTimeout, test } from "bun:test";
import type { JsonSchema } from "../../../src/contract/schema.ts";
import { captureBlock } from "../../../src/core/catalog/index.ts";
import { schemaDefaults, schemaMaps } from "../../../src/core/config/short.ts";

setDefaultTimeout(5000);

function capture(
  schema: JsonSchema,
  dependencies: Record<string, JsonSchema> = {},
) {
  const files: Record<string, string> = {
    "block.json": JSON.stringify({
      schemaVersion: "forge.block/1",
      id: "example.org/sample",
      version: "1.0.0",
      authorAbi: "forge.author/v2",
      profile: "trusted-action/v2",
      entry: "entry.cjs",
      docs: "docs.json",
      configSchema: "config.json",
      files: Object.keys(dependencies),
      operations: {
        "sample.run": {
          input: "value.json",
          output: "value.json",
          context: "stateless",
          effects: [],
          idempotent: true,
          callers: ["human"],
          stability: "experimental",
        },
      },
    }),
    "entry.cjs": "module.exports={}",
    "value.json": "true",
    "docs.json": JSON.stringify({ operations: {} }),
    "config.json": JSON.stringify(schema),
    ...Object.fromEntries(
      Object.entries(dependencies).map(([name, value]) => [
        name,
        JSON.stringify(value),
      ]),
    ),
  };
  return captureBlock("fixture", {
    open: () => ({
      ownership: "borrowed",
      value: { read: (name) => new TextEncoder().encode(files[name]) },
    }),
  });
}

test("captured schema walks are document-local and independent of declaration order", () => {
  const files: [string, JsonSchema][] = Array.from(
    { length: 66 },
    (_, index) => [
      `part-${index}.schema.json`,
      index === 65
        ? { type: "object" }
        : { $ref: `part-${index + 1}.schema.json` },
    ],
  );
  for (const ordered of [files, [...files].reverse()]) {
    const check = () =>
      capture(
        { $ref: "part-0.schema.json" },
        Object.fromEntries(ordered),
      ).problems("config.json", {});
    expect(check).not.toThrow();
    expect(check()).toEqual([]);
  }
  const recursive = capture(
    { $ref: "first.schema.json" },
    {
      "first.schema.json": {
        properties: { next: { $ref: "second.schema.json" } },
      },
      "second.schema.json": {
        properties: { next: { $ref: "first.schema.json" } },
      },
    },
  );
  expect(recursive.problems("config.json", { next: { next: {} } })).toEqual([]);
});

test("captured root and property siblings compose in their own document bases", () => {
  const block = capture(
    {
      $ref: "defs.json#/$defs/Config",
      $defs: { commands: { type: "object", default: { manual: "run" } } },
      required: ["tone"],
      properties: {
        commands: { $ref: "#/$defs/commands" },
        tone: { type: "string", default: "calm" },
      },
    },
    {
      "defs.json": {
        $defs: {
          Config: {
            type: "object",
            required: ["commands"],
            properties: { commands: { $ref: "#/$defs/commands" } },
          },
          commands: {
            type: "object",
            additionalProperties: { type: "string" },
            minProperties: 1,
          },
        },
      },
    },
  );
  const schema = block.resolvedSchema("config.json");
  expect(schema).toMatchObject({
    required: ["commands", "tone"],
    properties: {
      commands: {
        type: "object",
        minProperties: 1,
        additionalProperties: { type: "string" },
        default: { manual: "run" },
      },
    },
  });
  expect(schemaMaps(schema)).toEqual(["commands"]);
  expect(schemaDefaults(schema)).toEqual([
    { key: "commands", value: { manual: "run" } },
    { key: "tone", value: "calm" },
  ]);
  expect(
    block.problems("config.json", {
      commands: { manual: "run" },
      tone: "calm",
    }),
  ).toEqual([]);
});

test("true reference targets retain sibling map keywords and defaults", () => {
  const block = capture({
    type: "object",
    $defs: { allow: true, commands: { $ref: "#/$defs/allow" } },
    properties: {
      commands: {
        $ref: "#/$defs/commands",
        type: "object",
        additionalProperties: { type: "string" },
        default: { manual: "run" },
      },
    },
  });
  expect(
    block.problems("config.json", { commands: { manual: "run" } }),
  ).toEqual([]);
  const schema = block.resolvedSchema("config.json");
  expect(schemaMaps(schema)).toEqual(["commands"]);
  expect(schemaDefaults(schema)).toEqual([
    { key: "commands", value: { manual: "run" } },
  ]);
  expect(
    block.problems("config.json", { commands: { manual: 5 } }),
  ).not.toEqual([]);
});

test("plain true and false reference targets keep their boolean semantics", () => {
  const block = capture({
    type: "object",
    $defs: { allow: true, deny: false },
    properties: {
      allowed: { $ref: "#/$defs/allow" },
      denied: {
        $ref: "#/$defs/deny",
        type: "object",
        default: { manual: "run" },
      },
    },
  });
  const schema = block.resolvedSchema("config.json");
  expect(schema).toMatchObject({ properties: { allowed: {}, denied: false } });
  expect(schemaMaps(schema)).toEqual([]);
  expect(schemaDefaults(schema)).toEqual([]);
  expect(block.problems("config.json", { allowed: 5 })).toEqual([]);
  expect(block.problems("config.json", { denied: {} })).not.toEqual([]);
  expect(capture(true).problems("config.json", 5)).toEqual([]);
  expect(capture(false).problems("config.json", {})).not.toEqual([]);
});

test("property reference siblings keep fixed and closed objects out of maps", () => {
  const block = capture({
    type: "object",
    $defs: { map: { type: "object", additionalProperties: true } },
    properties: {
      fixed: {
        $ref: "#/$defs/map",
        properties: { manual: { type: "string" } },
      },
      closed: { $ref: "#/$defs/map", additionalProperties: false },
      open: { $ref: "#/$defs/map", default: {} },
      plain: { type: "object" },
    },
  });
  expect(schemaMaps(block.resolvedSchema("config.json"))).toEqual([
    "open",
    "plain",
  ]);
  expect(schemaDefaults(block.resolvedSchema("config.json"))).toEqual([
    { key: "open", value: {} },
  ]);
  expect(
    block.problems("config.json", { closed: { manual: "run" } }),
  ).not.toEqual([]);
});

test("recursive root and property references retain the bounded reading projection", () => {
  const root = capture({ $ref: "#" });
  expect(root.resolvedSchema("config.json")).toMatchObject({ $ref: "#" });
  const property = capture({
    type: "object",
    $defs: { recursive: { $ref: "#/$defs/recursive" } },
    properties: { commands: { $ref: "#/$defs/recursive" } },
  });
  expect(schemaMaps(property.resolvedSchema("config.json"))).toEqual([]);
  expect(property.resolvedSchema("config.json")).toMatchObject({
    properties: { commands: { $ref: "#/$defs/recursive" } },
  });
});

test("uncaptured references are still refused by the shared registry", () => {
  expect(() =>
    capture({
      type: "object",
      properties: { commands: { $ref: "missing.json" } },
    }),
  ).toThrow("does not resolve");
});

test("composed schemas treat __proto__, constructor and prototype as ordinary property names", () => {
  const outerProperties = JSON.parse(
    '{"__proto__":{"type":"string","default":"p"},"constructor":{"type":"string","default":"c"},"prototype":{"type":"number","default":1}}',
  ) as Record<string, JsonSchema>;
  const block = capture(
    {
      $ref: "base.json",
      properties: outerProperties,
    },
    {
      "base.json": {
        type: "object",
        properties: { plain: { type: "boolean" } },
      },
    },
  );
  const schema = block.resolvedSchema("config.json");
  if (!schema || typeof schema !== "object" || !("properties" in schema))
    throw new Error("expected composed schema with properties");
  const properties = schema.properties as Record<string, unknown>;
  expect(Object.getPrototypeOf(properties)).toBe(Object.prototype);
  expect(Object.hasOwn(properties, "__proto__")).toBe(true);
  expect(Object.hasOwn(properties, "constructor")).toBe(true);
  expect(Object.hasOwn(properties, "prototype")).toBe(true);
  expect(properties.type).toBeUndefined();
  expect(
    Object.getOwnPropertyDescriptor(properties, "__proto__")?.value,
  ).toEqual({ type: "string", default: "p" });
  expect(
    Object.getOwnPropertyDescriptor(properties, "constructor")?.value,
  ).toEqual({ type: "string", default: "c" });
  expect(
    Object.getOwnPropertyDescriptor(properties, "prototype")?.value,
  ).toEqual({ type: "number", default: 1 });
  expect(schemaDefaults(schema)).toEqual([
    { key: "__proto__", value: "p" },
    { key: "constructor", value: "c" },
    { key: "prototype", value: 1 },
  ]);
  const merged = capture(
    {
      $ref: "base.json",
      properties: JSON.parse(
        '{"__proto__":{"default":"p"},"constructor":{"default":"c"},"prototype":{"default":1}}',
      ) as Record<string, JsonSchema>,
    },
    {
      "base.json": {
        type: "object",
        properties: JSON.parse(
          '{"__proto__":{"type":"string"},"constructor":{"type":"string"},"prototype":{"type":"number"}}',
        ) as Record<string, JsonSchema>,
      },
    },
  ).resolvedSchema("config.json");
  if (!merged || typeof merged !== "object" || !("properties" in merged))
    throw new Error("expected merged schema with properties");
  const mergedProperties = merged.properties as Record<string, unknown>;
  expect(Object.getPrototypeOf(mergedProperties)).toBe(Object.prototype);
  expect(
    Object.getOwnPropertyDescriptor(mergedProperties, "__proto__")?.value,
  ).toEqual({ type: "string", default: "p" });
  expect(
    Object.getOwnPropertyDescriptor(mergedProperties, "constructor")?.value,
  ).toEqual({ type: "string", default: "c" });
  expect(
    Object.getOwnPropertyDescriptor(mergedProperties, "prototype")?.value,
  ).toEqual({ type: "number", default: 1 });
});
