import { expect, test } from "bun:test";
import { runCli } from "../../src/surface/cli.ts";
import { candidate, fakeCatalog } from "./fixtures/catalog.ts";

test("a declared one-word CLI spelling invokes its operation generically", async () => {
  const entry = {
    ...candidate("issue.trace", { args: ["target"], cli: "trace" }),
    inputSchema: {
      type: "object" as const,
      properties: { target: { type: "string" as const } },
      required: ["target"],
      additionalProperties: false,
    },
  };
  const catalog = fakeCatalog([entry]);
  const response = await runCli(catalog, ["trace", "src/file.txt:4"]);
  expect(response.envelope).toMatchObject({
    ok: true,
    op: "issue.trace",
    result: { target: "src/file.txt:4" },
  });
  expect(catalog.calls).toHaveLength(1);
  expect(catalog.calls[0]).toMatchObject({
    op: "issue.trace",
    input: { target: "src/file.txt:4" },
  });
}, 30_000);
