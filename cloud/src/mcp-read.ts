import manifest from "../../src/blocks/work/forge.block.json" with { type: "json" };
import { mcpToolName } from "../../src/contract/naming.ts";
import { PROJECT_NAME } from "./project-name.ts";

const ROUTE = new RegExp(`^/p/(${PROJECT_NAME})/mcp$`);

export const mcpReadProject = (request: Request): string | undefined =>
  ROUTE.exec(new URL(request.url).pathname)?.[1];

export interface McpReadTool {
  readonly op: string;
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

const operations = manifest.operations as unknown as Readonly<
  Record<string, { readonly callers: readonly string[] }>
>;

const ITEM_ID = { type: "string", minLength: 1, maxLength: 200 } as const;
const LABEL = { type: "string", minLength: 1, maxLength: 100 } as const;
const LABELS = {
  type: "array",
  maxItems: 64,
  uniqueItems: true,
  items: LABEL,
} as const;

const DECLARED: readonly Omit<McpReadTool, "name">[] = [
  {
    op: "issue.list",
    description: "List the project's issues.",
    inputSchema: {
      type: "object",
      properties: {
        parent: { type: "string", minLength: 1, maxLength: 200 },
        kind: { type: "string", minLength: 1, maxLength: 64 },
        label: LABELS,
        status: { enum: ["open", "closed"] },
        ready: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 1000 },
        createdSince: { type: "string", format: "date-time" },
        labels: LABELS,
      },
      additionalProperties: false,
    },
  },
  {
    op: "issue.show",
    description: "Show one issue by id.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: { id: ITEM_ID },
      additionalProperties: false,
    },
  },
];

export const MCP_READ_TOOLS: readonly McpReadTool[] = DECLARED.flatMap(
  (tool) => {
    const name = mcpToolName(tool.op);
    return name !== undefined &&
      operations[tool.op]?.callers.includes("agent") === true
      ? [{ ...tool, name }]
      : [];
  },
);

export const isMcpReadOp = (op: unknown): boolean =>
  MCP_READ_TOOLS.some((tool) => tool.op === op);

export function mcpCommandBody(
  op: string,
  input: unknown,
  actorId: string,
): string {
  return JSON.stringify({
    requestId: `mcp-${crypto.randomUUID()}`,
    op,
    input,
    context: { actor: { kind: "agent", id: actorId } },
  });
}
