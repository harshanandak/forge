import { expect, test } from "bun:test";
import { selectMcpTools } from "../../../src/contract/mcp.ts";
import { deviceCommands } from "../../../src/blocks/device/commands.ts";
test("no device operation is an MCP tool", () => {
  expect(deviceCommands).toHaveLength(4);
  expect(selectMcpTools(deviceCommands).tools).toEqual([]);
}, 5000);
