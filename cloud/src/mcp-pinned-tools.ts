import { hosted } from "./hosted-registration.ts";
import { withIntentId } from "./mcp-idempotency.ts";
import { MEMORY_TOOLS } from "./hosted-registration.ts";
import { MCP_TOOLS, PROJECT_PREFLIGHT_TOOL, type McpTool } from "./mcp-read.ts";

export function pinnedTools(registration: typeof hosted): readonly McpTool[] {
  return [
    ...MCP_TOOLS,
    ...MEMORY_TOOLS,
    ...registration.blockTools,
    PROJECT_PREFLIGHT_TOOL,
  ].map(withIntentId);
}
export const PINNED_MCP_TOOLS = pinnedTools(hosted);

export const PINNED_ALL_MCP_TOOLS: readonly McpTool[] = [
  ...PINNED_MCP_TOOLS,
  ...hosted.tools,
];
