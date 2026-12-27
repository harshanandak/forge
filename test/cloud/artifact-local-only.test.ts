import { expect, test } from "bun:test";
import { hostedMcpTools } from "../../cloud/src/clerk-mcp.ts";
import { parseCommand } from "../../cloud/src/issue-commands.ts";
import { compactProfileTools } from "../../cloud/src/mcp-catalog.ts";
import { mcpRpc } from "../../cloud/src/mcp-rpc.ts";
import manifest from "../../src/blocks/artifact/forge.block.json" with { type: "json" };
import { mcpToolName } from "../../src/contract/naming.ts";

const operations = Object.keys(manifest.operations);

for (const surface of ["unified", "pinned"] as const)
  test(`the ${surface} server neither lists nor runs an artifact tool`, async () => {
    const all = hostedMcpTools(surface);
    for (const tools of [all, compactProfileTools(all)]) {
      expect(
        tools.filter((tool) => /artifact/i.test(tool.name + tool.op)),
      ).toEqual([]);
      for (const op of operations) {
        const reply = await mcpRpc(
          new Request("https://w.example/mcp", {
            method: "POST",
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: mcpToolName(op), arguments: {} },
            }),
          }),
          () => Promise.reject(new Error("must not run")),
          undefined,
          { tools },
        );
        expect(await reply.json()).toMatchObject({
          error: { message: "Unknown tool or invalid arguments" },
        });
      }
    }
  }, 5_000);

test("the command route shared by hosted and self-hosted servers refuses artifact operations", () => {
  for (const op of operations)
    expect(() =>
      parseCommand(
        JSON.stringify({ requestId: "r1", op, input: {}, context: {} }),
        {} as Parameters<typeof parseCommand>[1],
      ),
    ).toThrow("No such command");
}, 5_000);
