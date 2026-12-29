import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { inputError } from "../../src/contract/input-error.ts";
import {
  SchemaRegistry,
  type SchemaObject,
} from "../../src/contract/schema.ts";
import { SCHEMA_DOCUMENTS } from "../../src/generated/schemas.ts";
import { runCli } from "../../src/surface/cli.ts";
import { dispatch } from "../../src/surface/dispatch.ts";
import { fakeCatalog } from "../surface/fixtures/catalog.ts";

setDefaultTimeout(30_000);

const root = resolve(import.meta.dirname, "../..");

function loadBlockSchema(rel: string): SchemaObject {
  return JSON.parse(readFileSync(resolve(root, rel), "utf8")) as SchemaObject;
}

test("lane evidence rejects PR URL with query token without echoing it in the envelope", () => {
  const secret = "PLACEHOLDER_LANE_EVIDENCE_TOKEN";
  const id = "https://test.invalid/lane-evidence";
  const schema = loadBlockSchema(
    "src/blocks/work/schemas/lane-evidence.input.json",
  );
  const registry = new SchemaRegistry([
    ...SCHEMA_DOCUMENTS,
    { ...schema, $id: id },
  ]);
  const problems = registry.validate(
    id,
    {
      id: "forge-2207",
      workspace: "/work/forge",
      branch: "fix/forge-2207",
      head: "a".repeat(40),
      digest: `sha256:${"b".repeat(64)}`,
      pr: `https://github.com/o/r/pull/7?token=${secret}`,
      generation: 1,
      expectRevision: 1,
      transition: "reserve",
      kind: "gate",
    },
    true,
  );
  const envelope = {
    ok: false,
    op: "lane.evidence",
    status: "FAIL",
    error: inputError("lane.evidence", problems),
    warnings: [],
  };
  expect(problems.length).toBeGreaterThan(0);
  expect(JSON.stringify(envelope)).not.toContain(secret);
  const observed = envelope.error.observed as {
    problems: readonly {
      pointer: string;
      keyword: string;
      expected: string;
      received: string;
    }[];
  };
  expect(observed.problems[0]).toMatchObject({
    pointer: "/pr",
    keyword: "pattern",
    received: "[redacted]",
  });
  expect(observed.problems[0]?.expected).toContain("https://github");
}, 30_000);

test("oversized issue-link URL is rejected without echoing it in the envelope", () => {
  const secret = "PLACEHOLDER_ISSUE_LINK_TOKEN";
  const id = "https://test.invalid/links";
  const schema = loadBlockSchema("src/blocks/work/schemas/links.input.json");
  const registry = new SchemaRegistry([
    ...SCHEMA_DOCUMENTS,
    { ...schema, $id: id },
  ]);
  const problems = registry.validate(
    id,
    { url: `https://example.com/?token=${secret}&pad=${"a".repeat(2000)}` },
    true,
  );
  const envelope = {
    ok: false,
    op: "issue.link",
    status: "FAIL",
    error: inputError("issue.link", problems),
    warnings: [],
  };
  expect(problems.length).toBeGreaterThan(0);
  expect(JSON.stringify(envelope)).not.toContain(secret);
  const observed = envelope.error.observed as {
    problems: readonly {
      pointer: string;
      keyword: string;
      expected: string;
      received: string;
    }[];
  };
  expect(observed.problems[0]).toMatchObject({
    pointer: "/url",
    keyword: "maxLength",
    expected: "must be at most 2000 characters",
    received: "[redacted]",
  });
}, 30_000);

test("catalog.call rejects unknown extra field values without echoing them in the envelope", async () => {
  const secret = "PLACEHOLDER_CATALOG_CALL_VALUE";
  const envelope = await dispatch(
    {
      list: () => [],
      invoke: () =>
        Promise.resolve({
          ok: true,
          op: "issue.show",
          status: "OK",
          result: {},
          warnings: [],
        }),
    },
    "catalog.call",
    {
      op: "issue.show",
      input: { id: "forge-2207" },
      extra: secret,
    },
    { caller: "agent" },
  );
  expect(envelope.ok).toBe(false);
  expect(JSON.stringify(envelope)).not.toContain(secret);
  if (envelope.ok) throw new Error("expected refusal");
  const observed = envelope.error.observed as {
    problems: readonly {
      pointer: string;
      keyword: string;
      expected: string;
      received: string;
    }[];
  };
  expect(observed.problems[0]).toMatchObject({
    pointer: "/extra",
    keyword: "additionalProperties",
    received: "[redacted]",
  });
  expect(observed.problems[0]?.expected).toContain("one of ");
}, 30_000);

test("inputError keeps non-secret primitive received values and redacts strings, arrays and objects", () => {
  const error = inputError("sample.op", [
    {
      pointer: "/count",
      keyword: "minimum",
      message: "must be at least 1",
      received: "0",
    },
    {
      pointer: "/delta",
      keyword: "minimum",
      message: "must be at least 1",
      received: "-3.5",
    },
    {
      pointer: "/enabled",
      keyword: "const",
      message: "expected true",
      received: "false",
    },
    {
      pointer: "/flag",
      keyword: "type",
      message: "expected boolean, got null",
      received: "null",
    },
    {
      pointer: "/name",
      keyword: "required",
      message: 'missing required property "name"',
      received: "missing",
    },
    {
      pointer: "/mode",
      keyword: "enum",
      message: 'expected one of ["fast","slow"]',
      expected: 'one of ["fast","slow"]',
      received: '"PLACEHOLDER_ENUM_SECRET"',
    },
    {
      pointer: "/tags",
      keyword: "maxItems",
      message: "must have at most 1 items",
      received: '["PLACEHOLDER_ARRAY_SECRET"]',
    },
    {
      pointer: "/meta",
      keyword: "maxProperties",
      message: "must have at most 0 properties",
      received: '{"token":"PLACEHOLDER_OBJECT_SECRET"}',
    },
  ]);
  const observed = error.observed as {
    problems: readonly { pointer: string; received: string }[];
  };
  const byPointer = new Map(
    observed.problems.map((entry) => [entry.pointer, entry.received]),
  );
  expect(byPointer.get("/count")).toBe("0");
  expect(byPointer.get("/delta")).toBe("-3.5");
  expect(byPointer.get("/enabled")).toBe("false");
  expect(byPointer.get("/flag")).toBe("null");
  expect(byPointer.get("/name")).toBe("missing");
  expect(byPointer.get("/mode")).toBe("[redacted]");
  expect(byPointer.get("/tags")).toBe("[redacted]");
  expect(byPointer.get("/meta")).toBe("[redacted]");
  expect(JSON.stringify(error)).not.toContain("PLACEHOLDER_");
}, 30_000);

const typeSchema = {
  $id: "https://test.invalid/type-rule",
  type: "object",
  properties: {
    title: { type: "string" },
    count: { type: "integer" },
    nested: { type: "object", properties: { name: { type: "string" } } },
  },
};
const typeProblems = (input: unknown) =>
  new SchemaRegistry([typeSchema]).validate(typeSchema.$id, input, true);

for (const [name, input, sentence] of [
  [
    "object",
    { title: { a: "PLACEHOLDER_TYPE_VALUE" } },
    "title must be text; received [redacted]",
  ],
  [
    "array",
    { title: ["PLACEHOLDER_TYPE_VALUE"] },
    "title must be text; received [redacted]",
  ],
  [
    "string",
    { count: "PLACEHOLDER_TYPE_VALUE" },
    "count must be integer; received [redacted]",
  ],
  [
    "nested field",
    { nested: { name: { a: "PLACEHOLDER_TYPE_VALUE" } } },
    "nested.name must be text; received [redacted]",
  ],
] as const) {
  test(`a type rule hides a rejected ${name} from the whole refusal`, () => {
    const error = inputError("sample.op", typeProblems(input));
    expect(error.message).toBe(`Invalid input for sample.op:\n${sentence}`);
    expect(JSON.stringify(error)).not.toContain("PLACEHOLDER_");
  }, 30_000);
}

test("a type rule still shows safe primitives", () => {
  for (const value of [42, true, null])
    expect(
      inputError("sample.op", typeProblems({ title: value })).message,
    ).toContain(`title must be text; received ${String(value)}`);
}, 30_000);

test("a type rule still shows the value from an author's own file", () => {
  const error = inputError(
    "block docs docs.json",
    typeProblems({ count: "1000" }),
    undefined,
    {},
    [],
    "docs.json",
  );
  expect(error.message).toContain(
    'docs.json: count must be integer; received "1000"',
  );
}, 30_000);

test("CLI JSON, CLI text and catalog.call hide a value rejected by a type rule", async () => {
  const input = { op: { a: "PLACEHOLDER_SURFACE_VALUE" } };
  for (const mode of [[], ["--text"]]) {
    const reply = await runCli(fakeCatalog(), [
      "catalog.describe",
      ...mode,
      "--input",
      JSON.stringify(input),
    ]);
    expect(reply.exitCode).toBe(6);
    expect(reply.stdout).toContain("op must be text; received [redacted]");
    expect(reply.stdout).not.toContain("PLACEHOLDER_");
  }
  const call = await dispatch(fakeCatalog(), "catalog.call", input, {
    caller: "agent",
  });
  expect(call).toMatchObject({ ok: false, error: { code: "INPUT_INVALID" } });
  expect(JSON.stringify(call)).toContain("received [redacted]");
  expect(JSON.stringify(call)).not.toContain("PLACEHOLDER_");
}, 30_000);
