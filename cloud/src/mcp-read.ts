import manifest from "../../src/blocks/work/forge.block.json" with { type: "json" };
import ClaimInput from "../../src/blocks/work/schemas/claim.input.json" with { type: "json" };
import CommentInput from "../../src/blocks/work/schemas/CommentInput.json" with { type: "json" };
import CreateItemInput from "../../src/blocks/work/schemas/CreateItemInput.json" with { type: "json" };
import ItemRef from "../../src/blocks/work/schemas/ItemRef.json" with { type: "json" };
import ListItemsInput from "../../src/blocks/work/schemas/ListItemsInput.json" with { type: "json" };
import { mcpToolName } from "../../src/contract/naming.ts";
import { bundleSchema } from "../../src/contract/schema-bundle.ts";
import {
  SchemaRegistry,
  type SchemaObject,
} from "../../src/contract/schema.ts";
import { SCHEMA_DOCUMENTS } from "../../src/generated/schemas.ts";
import { PROJECT_NAME } from "./project-name.ts";

const ROUTE = new RegExp(`^/p/(${PROJECT_NAME})/mcp$`);

export const mcpProject = (request: Request): string | undefined =>
  ROUTE.exec(new URL(request.url).pathname)?.[1];

const FEEDBACK_BUCKET_ROUTE = new RegExp(
  `^/p/(${PROJECT_NAME})/feedback-bucket$`,
);

export const feedbackBucketProject = (request: Request): string | undefined =>
  FEEDBACK_BUCKET_ROUTE.exec(new URL(request.url).pathname)?.[1];

export interface McpTool {
  readonly op: string;
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly readOnly: boolean;
}

const INPUTS: Readonly<Record<string, SchemaObject>> = {
  "schemas/ListItemsInput.json": ListItemsInput,
  "schemas/ItemRef.json": ItemRef,
  "schemas/CreateItemInput.json": CreateItemInput,
  "schemas/CommentInput.json": CommentInput,
  "schemas/claim.input.json": ClaimInput,
};

const schemaId = (path: string): string => `urn:forge:cloud-mcp:${path}`;
const registry = new SchemaRegistry([
  ...SCHEMA_DOCUMENTS,
  ...Object.entries(INPUTS).map(([path, schema]) => ({
    ...schema,
    $id: schemaId(path),
  })),
]);

function publishedSchema(path: string): SchemaObject {
  if (INPUTS[path] === undefined)
    throw new Error(`MCP input schema ${path} is not captured`);
  const bundled = bundleSchema(registry, schemaId(path));
  const ref = bundled.$ref;
  const defs = bundled.$defs;
  if (
    typeof ref !== "string" ||
    !ref.startsWith("#/$defs/") ||
    typeof defs !== "object" ||
    defs === null ||
    Array.isArray(defs)
  )
    return bundled;
  const def = (defs as Readonly<Record<string, unknown>>)[
    ref.slice("#/$defs/".length)
  ];
  if (typeof def !== "object" || def === null || Array.isArray(def))
    return bundled;
  return { ...(def as SchemaObject), $defs: defs };
}

const operations = manifest.operations as unknown as Readonly<
  Record<
    string,
    { readonly callers: readonly string[]; readonly input: string }
  >
>;

const DECLARED: readonly Omit<McpTool, "name" | "inputSchema">[] = [
  {
    op: "issue.list",
    description: "List the project's issues.",
    readOnly: true,
  },
  {
    op: "issue.show",
    description: "Show one issue by id.",
    readOnly: true,
  },
  {
    op: "issue.create",
    description: "Create an issue in the project.",
    readOnly: false,
  },
  {
    op: "issue.comment",
    description: "Comment on an issue in the project.",
    readOnly: false,
  },
  {
    op: "issue.claim",
    description: "Claim an issue in the project.",
    readOnly: false,
  },
  {
    op: "issue.release",
    description: "Release a held issue lease in the project.",
    readOnly: false,
  },
];

export const MCP_TOOLS: readonly McpTool[] = DECLARED.flatMap((tool) => {
  const declaration = operations[tool.op];
  const name = mcpToolName(tool.op);
  return declaration?.callers.includes("agent") === true && name !== undefined
    ? [
        {
          ...tool,
          name,
          inputSchema: publishedSchema(declaration.input),
        },
      ]
    : [];
});

export const LIST_PROJECTS_TOOL: McpTool = {
  op: "project.list",
  name: "list_projects",
  description:
    "List the projects this caller is authorized to use on the unified /mcp endpoint.",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  readOnly: true,
};

const PROJECT_PROPERTY = {
  type: "string",
  description:
    "Project name from list_projects. Required when the caller is authorized for more than one project; omit only when exactly one project is authorized.",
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
  MCP_TOOLS.some((tool) => tool.op === op);

export function mcpCommandBody(
  op: string,
  input: unknown,
  actorId: string,
): string {
  return JSON.stringify({
    requestId: `mcp-${crypto.randomUUID()}`,
    op,
    input,
    context: {
      actor: { kind: "agent", id: actorId },
      session: { id: actorId },
    },
  });
}
