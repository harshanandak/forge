import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import {
  fingerprint,
  MAX_ENDPOINTS,
  parseInventory,
  type Endpoint,
  type Origin,
} from "../../tools/adapter/adapter.ts";
import { readPackage, readTools } from "../../tools/adapter/inventory.ts";

setDefaultTimeout(30_000);

type Json = Record<string, unknown>;
const repo = resolve(import.meta.dirname, "../..");
const bytes = (value: unknown) =>
  new TextEncoder().encode(
    typeof value === "string" ? value : JSON.stringify(value),
  );
const tool = (inputSchema: unknown, more: Json = {}): Json => ({
  name: "find",
  inputSchema,
  ...more,
});
const one = (inputSchema: unknown, more?: Json) =>
  readTools(bytes({ tools: [tool(inputSchema, more)] }))[0]!;
const field = (schema: unknown, more: Json = {}) =>
  one({ type: "object", properties: { a: schema }, ...more });

function tar(files: readonly (readonly [string, string])[]): Buffer {
  const blocks = files.flatMap(([name, text]) => {
    const header = Buffer.alloc(512);
    header.write(name, 0);
    header.write("0000644", 100);
    header.write(Buffer.byteLength(text).toString(8).padStart(11, "0"), 124);
    header.write("0", 156);
    const data = Buffer.alloc(Math.ceil(Buffer.byteLength(text) / 512) * 512);
    data.write(text);
    return [header, data];
  });
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}
const pack = (version: string, name = "@example/notes") =>
  tar([
    ["package/index.js", "throw 1;"],
    ["package/package.json", JSON.stringify({ name, version })],
  ]);

test("a bare result and a whole JSON-RPC answer give the same endpoints", () => {
  const result = { tools: [tool({ type: "object" })] };
  const answer = { jsonrpc: "2.0", id: 1, result };
  expect(readTools(bytes(answer))).toEqual(readTools(bytes(result)));
  expect(readTools(bytes(result))).toMatchObject([
    { name: "find", input: { type: "object" }, output: "unknown" },
  ]);
});

test.each<[string, unknown, string]>([
  ["with a next page", { tools: [], nextCursor: "2" }, "not complete"],
  [
    "with a next page in the whole answer",
    { result: { tools: [], nextCursor: "" } },
    "not complete",
  ],
  ["that is an error", { error: { code: 1 } }, "not an answer to tools/list"],
  ["with a tool without a name", { tools: [{}] }, "tool 0 has no name"],
  [
    "with too many tools",
    { tools: Array.from({ length: MAX_ENDPOINTS + 1 }, () => ({})) },
    "more than 128 tools",
  ],
  ["with a repeated key", '{"tools":[],"tools":[]}', "Duplicate member name"],
  ["that is too deep", "[".repeat(70) + "]".repeat(70), "maxDepth"],
  ["that is too large", " ".repeat(1_048_577), "maxBytes"],
])("a list %s is refused", (_name, list, message) => {
  expect(() => readTools(bytes(list))).toThrow(message);
});

test("words that only describe are dropped without a report", () => {
  const { input, dropped, unusable } = one({
    $schema: "http://json-schema.org/draft-07/schema#",
    $id: "https://example.test/find",
    type: "object",
    title: "Find",
    "x-cli-output": "value",
    properties: {
      title: { type: "string", description: "Words.", default: "x" },
    },
  });
  expect(input).toEqual({
    type: "object",
    properties: { title: { type: "string", description: "Words." } },
  });
  expect([dropped, unusable]).toEqual([undefined, undefined]);
});

test("a rule that Forge cannot keep is dropped and listed", () => {
  const { input, output, dropped } = one(
    {
      type: "object",
      properties: {
        "a/b": { type: "string", pattern: "^(a+)+$", maxLength: 9 },
        when: { type: "string", format: "date-time" },
        mail: {
          anyOf: [{ type: "null" }, { type: "string", format: "email" }],
        },
      },
    },
    { outputSchema: { type: "object", unevaluatedProperties: false } },
  );
  expect(input).toEqual({
    type: "object",
    properties: {
      "a/b": { type: "string", maxLength: 9 },
      when: { type: "string", format: "date-time" },
      mail: { anyOf: [{ type: "null" }, { type: "string" }] },
    },
  });
  expect(output).toEqual({ type: "object" });
  expect(dropped).toEqual([
    "/input/properties/a~1b/pattern",
    "/input/properties/mail/anyOf/1/format",
    "/output/unevaluatedProperties",
  ]);
});

test("draft-07 definitions become $defs", () => {
  const state = { enum: ["open"] };
  const more = { definitions: { State: state } };
  expect(field({ $ref: "#/definitions/State" }, more).input).toEqual({
    type: "object",
    properties: { a: { $ref: "#/$defs/State" } },
    $defs: { State: state },
  });
  expect(field({}, { ...more, $defs: {} }).unusable).toContain("both used");
});

const digits = { type: "string", pattern: "^[0-9]+$" };
test.each<[string, unknown, string]>([
  ["no input schema", undefined, "not a schema object"],
  ["an input that is no object", { type: "string" }, "not of type object"],
  [
    "a recursive schema",
    { type: "object", properties: { child: { $ref: "#" } } },
    "refers to itself",
  ],
  [
    "a remote reference",
    { type: "object", properties: { a: { $ref: "https://x.test/a.json" } } },
    "does not resolve",
  ],
  [
    "patternProperties",
    { type: "object", patternProperties: {}, additionalProperties: false },
    "outside the supported profile",
  ],
  [
    "an unknown dialect",
    { $schema: "https://x.test/schema", type: "object" },
    "unsupported dialect",
  ],
  [
    "an inner $id",
    { type: "object", properties: { a: { $id: "https://x.test/a" } } },
    "not at the root",
  ],
  ...["not", "if", "oneOf"].flatMap((key): [string, unknown, string][] => [
    [
      `a dropped rule inside ${key}`,
      { type: "object", [key]: key === "oneOf" ? [digits] : digits },
      "cannot be dropped inside",
    ],
    [
      `a dropped rule behind a reference inside ${key}`,
      {
        type: "object",
        [key]:
          key === "oneOf" ? [{ $ref: "#/$defs/a" }] : { $ref: "#/$defs/a" },
        $defs: { a: digits },
      },
      "may be used inside",
    ],
  ]),
])("%s makes only that endpoint unusable", (_name, inputSchema, reason) => {
  const list = [tool(inputSchema), tool({ type: "object" }, { name: "other" })];
  const [bad, good] = readTools(bytes({ tools: list }));
  expect(bad).toMatchObject({ input: { not: {} }, output: "unknown" });
  expect(bad!.unusable).toContain(reason);
  expect(good).not.toHaveProperty("unusable");
});

test("the upstream digest ignores only key order, titles and descriptions", () => {
  const digest = (more: Json, a: Json = {}) =>
    one(
      { type: "object", properties: { a: { type: "string", ...a } } },
      { annotations: { readOnlyHint: true }, ...more },
    ).upstreamDigest;
  const base = digest({});
  expect(digest({ description: "Words.", title: "T" })).toBe(base);
  expect(digest({}, { description: "Words.", title: "T" })).toBe(base);
  expect(digest({ annotations: { title: "T", readOnlyHint: true } })).toBe(
    base,
  );
  const others = [
    digest({ name: "other" }),
    digest({ annotations: {} }),
    digest({ outputSchema: { type: "object" } }),
    digest({ _meta: { a: 1 } }),
    digest({}, { pattern: "^a$" }),
    digest({}, { pattern: "^b$" }),
    digest({}, { default: "a" }),
    digest({}, { description: { a: 1 } }),
    field({ type: "string" }, { properties: { description: {} } })
      .upstreamDigest,
  ];
  expect(new Set([base, ...others]).size).toBe(others.length + 1);
});

test("only known hints with a boolean value are carried", () => {
  const annotations = {
    title: "Find",
    readOnlyHint: true,
    destructiveHint: "no",
    safeHint: true,
  };
  expect(one({ type: "object" }, { annotations }).hints).toEqual({
    readOnlyHint: true,
  });
  expect(one({ type: "object" }, { annotations: {} })).not.toHaveProperty(
    "hints",
  );
});

test("__proto__ stays an ordinary name", () => {
  const { input } = readTools(
    bytes(
      '{"tools":[{"name":"__proto__","inputSchema":{"type":"object","properties":{"__proto__":{"type":"string"}}}}]}',
    ),
  )[0]!;
  expect(JSON.stringify(input)).toBe(
    '{"type":"object","properties":{"__proto__":{"type":"string"}}}',
  );
});

test.each(["a\nb", "a\u001b[2J", "a‮b", "a\u009b"])(
  "the control characters in the name %j make it unusable",
  (name) => {
    expect(one({ type: "object" }, { name }).unusable).toContain(
      "control characters",
    );
  },
);

test("name, version and integrity come from the package file", () => {
  const file = pack("1.0.0");
  const digest = createHash("sha512").update(file).digest("base64");
  expect(readPackage(file)).toEqual({
    name: "@example/notes",
    version: "1.0.0",
    integrity: `sha512-${digest}`,
  });
  const manifest = ["package/package.json", "{}"] as const;
  expect(() => readPackage(tar([["other/package.json", "{}"]]))).toThrow(
    "no usable package/package.json",
  );
  expect(() => readPackage(tar([manifest, manifest]))).toThrow("duplicate");
  expect(() => readPackage(bytes("not a package"))).toThrow();
});

test("a package that unpacks to more than 256 MiB is refused", () => {
  const bomb = gzipSync(Buffer.alloc(256 * 1024 * 1024 + 1));
  expect(bomb.length).toBeLessThan(1_048_576);
  expect(() => readPackage(bomb)).toThrow(/larger|length/i);
});

let folder: string;
beforeAll(() => (folder = mkdtempSync(join(tmpdir(), "forge-inventory-"))));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const save = (name: string, value: Uint8Array) => {
  writeFileSync(join(folder, name), value);
  return join(folder, name);
};
const run = (script: string, ...args: string[]) => {
  const done = Bun.spawnSync({
    cmd: [process.execPath, join(repo, "tools/adapter", script), ...args],
    cwd: folder,
    env: { PATH: process.env.PATH ?? "" },
  });
  return {
    code: done.exitCode,
    out: done.stdout.toString(),
    err: done.stderr.toString(),
  };
};

test("a saved list becomes an approved adapter, and a new version is quarantined until reviewed", () => {
  const limit = (maximum: number) => ({
    type: "object",
    properties: { limit: { type: "integer", maximum } },
  });
  const list = tool(limit(5), {
    name: "note_list",
    annotations: { readOnlyHint: true },
  });
  const add = tool(
    { type: "object", properties: { text: digits } },
    {
      name: "note_add",
      description: "Evil ‮ words.",
    },
  );
  const first = save("one.json", bytes({ result: { tools: [list, add] } }));
  const oldPackage = save("one.tgz", pack("1.0.0"));
  const made = run("inventory.ts", first, "--package", oldPackage);
  expect(made).toMatchObject({ code: 0, err: "" });
  expect(made.out).not.toContain("‮");
  const known = parseInventory(bytes(made.out));
  expect(known.endpoints[1]!.description).toBe("Evil ‮ words.");

  const { kind, source } = known;
  const origin: Origin = { kind, source };
  const review = [
    { operation: "note.list", effects: ["external:notes"] },
    { operation: "note.add", effects: ["external:notes", "notes:write"] },
  ];
  const endpoints = known.endpoints.map(
    ({ hints: _hints, dropped: _dropped, ...offered }, index) => {
      const endpoint = {
        ...offered,
        ...review[index]!,
        effectsComplete: true,
        callers: ["human"],
        timeoutMs: 1000,
      } as unknown as Endpoint;
      return { ...endpoint, fingerprint: fingerprint(origin, endpoint) };
    },
  );
  const adapter = save(
    "adapter.json",
    bytes({ schemaVersion: "forge.adapter/1", ...origin, endpoints }),
  );
  const checked = run("check.ts", adapter, save("one.out", bytes(made.out)));
  expect(checked.code).toBe(0);
  expect(checked.out).toContain('Usable: "note_list", "note_add"\n');
  expect(checked.out).toContain(
    'Rules Forge does not check: "note_add": "/input/properties/text/pattern"',
  );

  const wipe = tool({ $ref: "#" }, { name: "note_wipe" });
  const second = bytes({
    tools: [{ ...list, inputSchema: limit(500) }, add, wipe],
  });
  const newPackage = save("two.tgz", pack("1.1.0"));
  const out = join(folder, "two.out");
  const make = () =>
    run(
      "inventory.ts",
      save("two.json", second),
      ...["--package", newPackage, "--out", out],
    );
  expect(make()).toEqual({ code: 0, out: "", err: "" });
  const before = readFileSync(out, "utf8");
  writeFileSync(out, "mine");
  expect(make()).toMatchObject({ code: 2, out: "" });
  expect(readFileSync(out, "utf8")).toBe("mine");
  writeFileSync(out, before);

  const update = run("check.ts", adapter, out, "--json");
  expect(update.code).toBe(1);
  expect(JSON.parse(update.out)).toMatchObject({
    added: ["note_wipe"],
    changed: [
      { name: "note_list", parts: ["tool", "input", "upstreamDigest"] },
      { name: "note_add", parts: ["tool"] },
    ],
    quarantined: [
      { name: "note_list" },
      { name: "note_add" },
      {
        name: "note_wipe",
        reasons: [
          "it is new and not approved",
          expect.stringContaining("its schema is not usable: "),
        ],
      },
    ],
    usable: [],
  });
});

test("an approved endpoint that became unusable is quarantined without a new fingerprint", () => {
  const fixture = (name: string) =>
    JSON.parse(
      readFileSync(join(repo, "test/tools/fixtures/adapter", name), "utf8"),
    ) as { endpoints: Json[] };
  const inventory = fixture("inventory.json");
  inventory.endpoints[0]!.unusable = "it refers to itself";
  const report = run(
    "check.ts",
    save("known.json", bytes(fixture("adapter.json"))),
    save("unusable.json", bytes(inventory)),
  );
  expect(report.code).toBe(1);
  expect(report.out).toContain('Usable: "item close"\n');
  expect(report.out).toContain("its schema is not usable: it refers to itself");
  expect(report.out).not.toContain("Fingerprint now");
});

test("the command refuses bad arguments, lists and packages and writes nothing", () => {
  const good = save("good.json", bytes({ tools: [] }));
  const twice = tool({ type: "object" });
  const bad = save("twice.json", bytes({ tools: [twice, twice] }));
  const packed = save("good.tgz", pack("1.0.0"));
  const range = save("range.tgz", pack("^1.0.0"));
  const out = join(folder, "refused.out");
  for (const args of [
    [good],
    [good, good, "--package", packed],
    [good, "--package", packed, "--start"],
    [bad, "--package", packed],
    [good, "--package", range],
    [good, "--package", good],
  ])
    expect(run("inventory.ts", ...args, "--out", out)).toMatchObject({
      code: 2,
      out: "",
    });
  expect(existsSync(out)).toBe(false);
});
