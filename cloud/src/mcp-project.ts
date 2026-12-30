import {
  READ_ONLY_TOOL_ANNOTATIONS,
  type McpTool,
} from "../../src/contract/mcp-annotations.ts";
import { hosted } from "./hosted-registration.ts";
import { BLOCK_TOOLS } from "./hosted-registration.ts";
import { requiringLeaseGeneration, splitLeaseGeneration } from "./mcp-lease.ts";
import { MEMORY_TOOLS } from "./hosted-registration.ts";
import { PROJECT_NAME } from "./project-name.ts";

const ROUTE = new RegExp(`^/p/(${PROJECT_NAME})/mcp$`);

export const mcpProject = (request: Request): string | undefined =>
  ROUTE.exec(new URL(request.url).pathname)?.[1];

const FEEDBACK_BUCKET_ROUTE = new RegExp(
  `^/p/(${PROJECT_NAME})/feedback-bucket$`,
);

export const feedbackBucketProject = (request: Request): string | undefined =>
  FEEDBACK_BUCKET_ROUTE.exec(new URL(request.url).pathname)?.[1];

export type { McpTool } from "../../src/contract/mcp-annotations.ts";

import {
  MCP_TOOLS as workTools,
  PROJECT_PREFLIGHT_TOOL,
} from "../../src/blocks/work/hosted-tools.ts";
export { PROJECT_PREFLIGHT_TOOL };
export const MCP_TOOLS = workTools.map(requiringLeaseGeneration);

export const LIST_PROJECTS_TOOL: McpTool = {
  op: "project.list",
  name: "list_projects",
  description: "List authorized projects.",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  annotations: READ_ONLY_TOOL_ANNOTATIONS,
};

export const PROJECT_PROPERTY = {
  type: "string",
  description: "Project name from list_projects.",
} as const;

export function withProjectParameter(tool: McpTool): McpTool {
  const properties = tool.inputSchema.properties;
  const base =
    typeof properties === "object" &&
    properties !== null &&
    !Array.isArray(properties)
      ? (properties as Readonly<Record<string, unknown>>)
      : {};
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: { ...base, project: PROJECT_PROPERTY },
    },
  };
}

export const isMcpOp = (op: unknown): boolean =>
  MCP_TOOLS.some((tool) => tool.op === op) ||
  MEMORY_TOOLS.some((tool) => tool.op === op) ||
  BLOCK_TOOLS.some((tool) => tool.op === op) ||
  op === PROJECT_PREFLIGHT_TOOL.op ||
  (hosted.blocks && op === "cloud.block-invoke");

export function mcpCommandBody(
  op: string,
  input: unknown,
  actorId: string,
  requestId: string = `mcp-${crypto.randomUUID()}`,
  snapshotRev?: string,
  sessionId?: string | null,
): string {
  const call = splitLeaseGeneration(op, input);
  return JSON.stringify({
    requestId,
    op,
    input: call.input,
    ...(snapshotRev === undefined ? {} : { snapshotRev }),
    context: {
      ...call.context,
      actor: { kind: "agent", id: actorId },
      session: {
        id:
          sessionId === undefined || sessionId === null || sessionId === ""
            ? actorId
            : sessionId,
      },
    },
  });
}
