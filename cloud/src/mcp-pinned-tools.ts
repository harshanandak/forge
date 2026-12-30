import { hosted } from "./hosted-registration.ts";
import { withIntentId } from "./mcp-idempotency.ts";
import type { McpTool } from "./mcp-project.ts";

export function pinnedTools(registration: typeof hosted): readonly McpTool[] {
  return [
    ...registration.workTools,
    ...registration.memoryTools,
    ...registration.blockTools,
    ...registration.preflightTools,
  ].map(withIntentId);
}
export const PINNED_MCP_TOOLS = pinnedTools(hosted);

export const PINNED_ALL_MCP_TOOLS: readonly McpTool[] = [
  ...PINNED_MCP_TOOLS,
  ...hosted.tools,
];
