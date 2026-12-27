import { expect, test } from "bun:test";
import { runCli } from "../../src/surface/cli.ts";
import inputSchema from "../../src/core/config/schemas/doctor.input.json" with { type: "json" };
import type { McpCandidate } from "../../src/contract/mcp.ts";
test("doctor collects repeated host flags in order and keeps share singular", async () => {
  const entry: McpCandidate = {
    op: "doctor.run",
    admitted: true,
    inputSchema,
    docs: { title: "Check", summary: "Check.", examples: [] },
    declaration: {
      cli: "doctor",
      input: "input.json",
      output: "output.json",
      context: "stateless",
      effects: ["external:process"],
      idempotent: false,
      callers: ["agent", "human"],
      stability: "experimental",
    },
  };
  const inputs: unknown[] = [];
  const run = (args: string[]) =>
    runCli(
      {
        list: () => [entry],
        invoke: (request) => {
          inputs.push(request.input);
          return Promise.resolve({
            ok: true,
            op: entry.op,
            status: "OK",
            result: {},
            warnings: [],
          });
        },
      },
      ["doctor", ...args],
    );
  await run(["--host", "first", "--host=user@second"]);
  await run(["--share", "one", "--share", "two"]);
  expect(inputs).toEqual([{ host: ["first", "user@second"] }]);
}, 5000);
