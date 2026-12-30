import { BLOCK_TOOLS } from "./mcp-blocks.ts";
import { hosted } from "./hosted-registration.ts";
import { withIntentId } from "./mcp-idempotency.ts";
import { MEMORY_TOOLS } from "./mcp-memory.ts";
import { MCP_TOOLS, PROJECT_PREFLIGHT_TOOL, type McpTool } from "./mcp-read.ts";

export const PINNED_MCP_TOOLS: readonly McpTool[] = [
  ...MCP_TOOLS,
  ...MEMORY_TOOLS,
  ...BLOCK_TOOLS,
  PROJECT_PREFLIGHT_TOOL,
].map(withIntentId);

export const PINNED_ALL_MCP_TOOLS: readonly McpTool[] = [
  ...PINNED_MCP_TOOLS,
  ...hosted.tools,
];
