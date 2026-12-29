import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssembly } from "../../src/assembly/index.ts";
import { projectMcpTool } from "../../src/contract/mcp.ts";
import { mcpToolName } from "../../src/contract/naming.ts";
import {
  DIRECT_SUBSCHEMAS,
  isSchemaObject,
  validateWithSchema,
  type SchemaObject,
} from "../../src/contract/schema.ts";
import { discoveryOperations } from "../../src/surface/discovery.ts";
import { createMcpHandlers, publishable } from "../../src/surface/mcp.ts";
import { serveListed } from "../support/shipped-blocks.ts";
import { candidate, fakeCatalog } from "./fixtures/catalog.ts";

setDefaultTimeout(30_000);

function expanded(schema: SchemaObject, output = false) {
  const defs = schema.$defs as SchemaObject;
  const visit = (part: unknown): unknown => {
    if (!isSchemaObject(part)) return part;
    const entries = Object.entries(part).filter(
      ([key]) =>
        key !== "$defs" &&
        key !== "$schema" &&
        !(output && key === "description"),
    );
    const children = entries.map(([key, value]): [string, unknown] => {
      if (key === "$ref" && typeof value === "string") {
        const name = value.slice("#/$defs/".length);
        if (!Object.hasOwn(defs, name)) throw new Error(value);
        return [key, visit(defs[name])];
      }
      if (key === "properties" && isSchemaObject(value))
        return [
          key,
          Object.fromEntries(
            Object.entries(value).map(([k, v]) => [k, visit(v)]),
          ),
        ];
      if (["anyOf", "oneOf", "allOf"].includes(key) && Array.isArray(value))
        return [key, value.map(visit)];
      return [key, DIRECT_SUBSCHEMAS.has(key) ? visit(value) : value];
    });
    const result: SchemaObject = Object.fromEntries(children);
    return entries.length === 1 && "$ref" in result ? result.$ref : result;
  };
  return visit(schema);
}

function shorten(inputSchema: SchemaObject) {
  return createMcpHandlers(
    fakeCatalog([
      { ...candidate(), inputSchema, projectSchema: () => inputSchema },
    ]),
  ).listTools()[0]!.inputSchema;
}

const text = {
  type: "string",
  minLength: 1,
  maxLength: 2000,
  description: "The text to save with this entry.",
};
const pair = {
  type: "object",
  properties: { left: text, right: { type: "number" } },
};

test("the largest repeated schema is shared across schema positions and literal data stays intact", () => {
  const schema = {
    type: "object",
    properties: {
      a: pair,
      b: { properties: pair.properties, type: "object" },
      c: { items: pair },
      d: { oneOf: [pair] },
    },
    required: ["a", "b"],
    const: pair,
    enum: [pair],
    default: pair,
    examples: [pair],
  };
  const after = shorten(schema);
  expect(after.$defs).toEqual({ "0": pair });
  expect(after.properties).toEqual({
    a: { $ref: "#/$defs/0" },
    b: { $ref: "#/$defs/0" },
    c: { items: { $ref: "#/$defs/0" } },
    d: { oneOf: [{ $ref: "#/$defs/0" }] },
  });
  expect(expanded(after)).toEqual(schema);
  expect(JSON.stringify(after).length).toBeLessThan(
    JSON.stringify(schema).length,
  );
});

test("distinct descriptions, unique parts and unprofitable repeats stay inline", () => {
  const schema = {
    type: "object",
    properties: {
      a: text,
      b: { ...text, description: "Other text" },
      c: { type: "number" },
      d: { type: "number" },
    },
  };
  expect(shorten(schema)).toEqual(schema);
  expect(shorten({ type: "object", properties: { a: text } })).toEqual({
    type: "object",
    properties: { a: text },
  });
});

test("sharing preserves existing names and follows single-use inlining", () => {
  const ref = { $ref: "#/$defs/0" };
  const schema = {
    type: "object",
    $defs: { "0": { type: "integer" }, once: pair },
    properties: { a: ref, b: ref, c: { $ref: "#/$defs/once" }, d: pair },
  };
  const after = shorten(schema);
  expect(after.$defs).toEqual({ "0": { type: "integer" }, "1": pair });
  expect(expanded(after)).toEqual(expanded(schema));
});

test("recursive definitions retain their repeated parts", () => {
  const ref = { $ref: "#/$defs/node" };
  const schema = {
    type: "object",
    properties: { head: ref },
    $defs: {
      node: { type: "object", properties: { next: ref, a: pair, b: pair } },
    },
  };
  expect(shorten(schema)).toEqual(schema);
});

test("shipped tool schemas expand to their original contracts and selected samples validate before and after sharing", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-schema-"));
  const names = ["work", "memory", "check"];
  const release = serveListed(names, join(root, "builtins"));
  try {
    mkdirSync(join(root, ".forge"));
    const blocks = Object.fromEntries(
      names.map((name) => [
        name,
        {
          source: { builtin: `forge/${name}` },
          ...(name === "check"
            ? { config: { commands: { probe: "node --version" } } }
            : {}),
        },
      ]),
    );
    writeFileSync(
      join(root, ".forge/config.yaml"),
      JSON.stringify({ schemaVersion: "forge.config/1", blocks }),
    );
    const assembly = await createAssembly({
      root,
      deviceRoot: join(root, "device"),
    });
    try {
      const entries = [...assembly.catalog.list(), ...discoveryOperations];
      const tools = createMcpHandlers(assembly.catalog).listTools();
      const enabled = createMcpHandlers(
        assembly.catalog,
        {},
        {
          batch: {
            pending: new WeakMap(),
            callTool: () => Promise.resolve(undefined),
          },
        },
      ).listTools();
      expect(enabled.at(-1)?.name).toBe("catalog_batch");
      expect(enabled.slice(0, -1)).toEqual([...tools]);
      expect(
        Buffer.byteLength(
          JSON.stringify({
            tools: enabled.map(({ title: _title, ...rest }) => rest),
          }),
        ),
      ).toBeLessThanOrEqual(143_970);
      const samples = new Map([
        ["memory_search", { query: "notes" }],
        ["memory_add", { level: "device", text: "Save this note" }],
      ]);
      for (const tool of tools) {
        const entry = entries.find(
          (item) => mcpToolName(item.op) === tool.name,
        )!;
        const before = projectMcpTool(publishable(entry))!;
        expect(expanded(tool.inputSchema)).toEqual(
          expanded(before.inputSchema),
        );
        expect(tool.outputSchema && expanded(tool.outputSchema, true)).toEqual(
          before.outputSchema && expanded(before.outputSchema, true),
        );
        const sample = samples.get(tool.name);
        if (!sample) continue;
        for (const schema of [before.inputSchema, tool.inputSchema]) {
          expect(validateWithSchema(schema, sample)).toEqual([]);
          expect(
            validateWithSchema(schema, { ...sample, level: 42 }),
          ).not.toEqual([]);
        }
        samples.delete(tool.name);
      }
      expect(samples.size).toBe(0);
    } finally {
      await assembly.close();
    }
  } finally {
    release();
    rmSync(root, { recursive: true, force: true });
  }
});
