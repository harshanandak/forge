import { expect, test } from "bun:test";
import { runCli } from "../../src/surface/cli.ts";
import { candidate, fakeCatalog } from "./fixtures/catalog.ts";

function messageEntry(op: string, shorthand = false) {
  return {
    ...candidate(op, { args: ["message"], shorthand }),
    inputSchema: {
      type: "object" as const,
      properties: { message: { type: "string" as const } },
      required: ["message"],
      additionalProperties: false,
    },
  };
}

test("bare shorthand follows the declared shorthand flag", async () => {
  const catalog = fakeCatalog([
    messageEntry("report.create", true),
    messageEntry("feedback.create", true),
    messageEntry("note.create"),
  ]);
  const bare = await runCli(catalog, ["report", "Build is red"]);
  expect(bare.envelope).toMatchObject({
    ok: true,
    op: "report.create",
    result: { message: "Build is red" },
  });
  const declared = await runCli(catalog, ["report", "create", "msg"]);
  expect(declared.envelope).toMatchObject({
    ok: true,
    op: "report.create",
    result: { message: "msg" },
  });
  const mixed = await runCli(catalog, [
    "report",
    "Build is red",
    "--input",
    JSON.stringify({ message: "other" }),
  ]);
  expect(mixed.envelope).toMatchObject({
    ok: false,
    error: {
      code: "INPUT_INVALID",
      message: "Do not mix --input with operation arguments.",
    },
  });
  const other = await runCli(catalog, ["note", "hello"]);
  expect(other.envelope).toMatchObject({
    ok: false,
    error: { code: "UNKNOWN_COMMAND" },
  });
  const renamed = await runCli(catalog, ["feedback", "Build is red"]);
  expect(renamed.envelope).toMatchObject({
    ok: true,
    op: "feedback.create",
    result: { message: "Build is red" },
  });
  expect(catalog.calls.map(({ op, input }) => ({ op, input }))).toEqual([
    { op: "report.create", input: { message: "Build is red" } },
    { op: "report.create", input: { message: "msg" } },
    { op: "feedback.create", input: { message: "Build is red" } },
  ]);
}, 30000);
