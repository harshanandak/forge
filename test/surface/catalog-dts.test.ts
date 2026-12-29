import { expect, test, setDefaultTimeout } from "bun:test";
import { PassThrough } from "node:stream";
import { runCli } from "../../src/surface/cli.ts";
import { runCommand } from "../../src/surface/command.ts";
import { candidate, fakeCatalog } from "./fixtures/catalog.ts";

setDefaultTimeout(5000);
const args = ["catalog", "--dts"];

async function pipe(argv: string[], catalog = fakeCatalog()) {
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  const code = await runCommand(argv, {
    catalog,
    version: "1",
    output,
    errorOutput,
  });
  return {
    code,
    stdout: String(output.read() ?? ""),
    stderr: String(errorOutput.read() ?? ""),
  };
}

test("the pipe contains only declarations and preserves quoted control characters", async () => {
  const result = await pipe(
    args,
    fakeCatalog([
      { ...candidate('x."\\\n'), inputSchema: { const: "a\u202eb" } },
    ]),
  );
  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout.startsWith("export type ForgeCatalog = {\n")).toBe(true);
  expect(result.stdout).toContain(
    String.raw`"x.\"\\\u000a": { readonly input: "a\u202eb"; readonly output: unknown;`,
  );
  expect(result.stdout.endsWith("\n}\n")).toBe(true);
});

test("one discovery filters before projection and never invokes", async () => {
  let lists = 0;
  const sides: string[] = [];
  const hidden = [
    { ...candidate("hidden.denied"), admitted: false },
    candidate("hidden.human", { callers: ["human"] }),
    candidate("hidden.write", { effects: ["project:write"] }),
  ].map((entry) => ({
    ...entry,
    get inputSchema(): never {
      throw new Error("hidden");
    },
  }));
  const catalog = fakeCatalog();
  const result = await runCli(
    {
      ...catalog,
      list: () => {
        lists++;
        return [
          ...hidden,
          {
            ...candidate(),
            projectSchema(side) {
              sides.push(side);
              return { const: side };
            },
          },
        ];
      },
    },
    args,
    { caller: "agent", readOnly: true },
  );
  expect(lists).toBe(1);
  expect(catalog.calls).toEqual([]);
  expect(sides).toEqual(["input", "output"]);
  expect(result.stdout).toContain(
    'readonly input: "input"; readonly output: "output";',
  );
  expect(result.stdout).not.toContain("hidden.");
});

test("operation and member order is stable while union order follows the schema", async () => {
  const entries = [
    candidate("z.last", { retryKey: true }),
    {
      ...candidate("A.first"),
      inputSchema: {
        type: "object",
        required: ["missing", "Z"],
        properties: {
          a: { type: ["string", "null"] },
          Z: {
            type: "array",
            items: { oneOf: [{ enum: [3, true, "x"] }, { type: "string" }] },
          },
        },
      },
      outputSchema: {
        type: "object",
        additionalProperties: { type: "integer" },
      },
    },
  ];
  const first = await pipe(args, fakeCatalog(entries));
  const reversed = entries.toReversed().map((entry) => ({
    ...entry,
    inputSchema: {
      ...entry.inputSchema,
      properties: Object.fromEntries(
        Object.entries(entry.inputSchema.properties ?? {}).reverse(),
      ),
    },
  }));
  expect(await pipe(args, fakeCatalog(reversed))).toEqual(first);
  expect(first.stdout.indexOf('"A.first"')).toBeLessThan(
    first.stdout.indexOf('"z.last"'),
  );
  expect(first.stdout).toContain(
    '"Z": Array<3 | true | "x" | string>; "a"?: string | null; "missing": unknown; [key: string]: unknown;',
  );
  expect(first.stdout).toContain("readonly output: Record<string, number>");
  expect(first.stdout).toContain('"intent_id"?: string');
});

test("local pointers and boolean schemas resolve while unsafe branches widen", async () => {
  const inputSchema = {
    type: "object",
    additionalProperties: false,
    $defs: { "a/b": { type: "boolean" } },
    properties: {
      good: { $ref: "#/%24defs/a~1b" },
      bad: { $ref: "#/%ZZ" },
      missing: { $ref: "#/no" },
      cycle: { $ref: "#" },
      external: { $ref: "file:///missing" },
      inherited: { $ref: "#/constructor" },
      intersection: { allOf: [{ type: "string" }] },
      mixed: { anyOf: [{ type: "string" }, true] },
      no: false,
    },
  };
  const result = await pipe(
    args,
    fakeCatalog([{ ...candidate(), inputSchema }]),
  );
  expect(result.stdout).toContain('"good"?: boolean');
  expect(result.stdout).toContain('"no"?: never');
  expect(result.stdout).toContain('"intersection"?: (string)');
  for (const name of [
    "bad",
    "missing",
    "cycle",
    "external",
    "inherited",
    "mixed",
  ])
    expect(result.stdout).toContain(`"${name}"?: unknown`);
});

test("depth and work limits leave the output type intact", async () => {
  let deep: Record<string, unknown> = { type: "string" };
  for (let i = 0; i < 66; i++) deep = { type: "array", items: deep };
  for (const inputSchema of [
    deep,
    { enum: Array.from({ length: 20001 }, () => 1) },
  ]) {
    const result = await pipe(
      args,
      fakeCatalog([
        { ...candidate(), inputSchema, outputSchema: { type: "boolean" } },
      ]),
    );
    expect(result.stdout).toContain(
      '"sample.echo": { readonly input: unknown; readonly output: boolean;',
    );
  }
});

test("conflicts and duplicate names leave stdout empty", async () => {
  for (const argv of [
    ...[
      "--json",
      "--text",
      "--help",
      "--dry-run",
      "--input",
      "--input={}",
      "--dts",
      "extra",
    ].map((flag) => [...args, flag]),
    ["--help", ...args],
    ["catalog", "list", "--dts"],
    args,
  ]) {
    const result = await pipe(
      argv,
      argv === args ? fakeCatalog([candidate(), candidate()]) : fakeCatalog(),
    );
    expect(result.code).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr.length).toBeGreaterThan(0);
  }
});

test("ordinary catalog flags and literal arguments keep their meaning", async () => {
  for (const argv of [
    ["catalog", "list", "--json"],
    ["catalog", "--help"],
    ["catalog", "list", "--text"],
  ]) {
    const result = await pipe(argv);
    expect(result.code).toBe(0);
    expect(result.stdout.length).toBeGreaterThan(0);
  }
  expect((await pipe(["catalog", "--help"])).stdout).toContain("--dts");
  const result = await pipe(["catalog", "search", "--", "--dts"]);
  expect(result.code).toBe(0);
  expect(result.stdout).not.toContain("ForgeCatalog");
});

test("typed siblings survive conditional rules and alternatives with untyped branches", async () => {
  const inputSchema = {
    type: "object",
    properties: {
      value: { type: "string", not: { const: "" } },
      flag: { type: "boolean", anyOf: [true, { const: false }] },
      data: {
        type: "object",
        properties: { count: { type: "integer" } },
        if: { required: ["count"] },
        then: { required: ["other"] },
      },
      pair: {
        type: "array",
        prefixItems: [{ type: "integer" }, { type: "boolean" }],
        items: false,
      },
      settings: {
        type: "object",
        patternProperties: { "^x": { type: "string" } },
      },
    },
  };
  const result = await pipe(
    args,
    fakeCatalog([{ ...candidate(), inputSchema }]),
  );
  expect(result.stdout).toContain('"value"?: string');
  expect(result.stdout).toContain('"flag"?: boolean');
  expect(result.stdout).toContain('"count"?: number');
  expect(result.stdout).toContain('"pair"?: Array<number | boolean | never>');
  expect(result.stdout).toContain('"settings"?: Record<string, unknown>');
}, 5000);
