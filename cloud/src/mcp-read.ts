import manifest from "../../src/blocks/work/forge.block.json" with { type: "json" };
import ClaimInput from "../../src/blocks/work/schemas/claim.input.json" with { type: "json" };
import CloseInput from "../../src/blocks/work/schemas/CloseInput.json" with { type: "json" };
import CommentInput from "../../src/blocks/work/schemas/CommentInput.json" with { type: "json" };
import CreateItemInput from "../../src/blocks/work/schemas/CreateItemInput.json" with { type: "json" };
import ItemRef from "../../src/blocks/work/schemas/ItemRef.json" with { type: "json" };
import ListItemsInput from "../../src/blocks/work/schemas/ListItemsInput.json" with { type: "json" };
import OrientInput from "../../src/blocks/work/schemas/OrientInput.json" with { type: "json" };
import PreflightInput from "../../src/blocks/work/schemas/project-preflight.input.json" with { type: "json" };
import ReleaseInput from "../../src/blocks/work/schemas/ReleaseInput.json" with { type: "json" };
import UpdateItemInput from "../../src/blocks/work/schemas/UpdateItemInput.json" with { type: "json" };
import { mcpToolName } from "../../src/contract/naming.ts";
import { bundleSchema } from "../../src/contract/schema-bundle.ts";
import {
  SchemaRegistry,
  type SchemaObject,
} from "../../src/contract/schema.ts";
import { SCHEMA_DOCUMENTS } from "../../src/generated/schemas.ts";
import {
  READ_ONLY_TOOL_ANNOTATIONS,
  ADDITIVE_WRITE_TOOL_ANNOTATIONS,
  IDEMPOTENT_WRITE_TOOL_ANNOTATIONS,
  type McpToolAnnotations,
} from "../../src/contract/mcp-annotations.ts";
import { BLOCK_TOOLS } from "./mcp-blocks.ts";
import { splitLeaseGeneration, requiringLeaseGeneration } from "./mcp-lease.ts";
import { MEMORY_TOOLS } from "./mcp-memory.ts";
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
  readonly annotations: McpToolAnnotations;
}

const INPUTS: Readonly<Record<string, SchemaObject>> = {
  "schemas/ListItemsInput.json": ListItemsInput,
  "schemas/ItemRef.json": ItemRef,
  "schemas/OrientInput.json": OrientInput,
  "schemas/project-preflight.input.json": PreflightInput,
  "schemas/CreateItemInput.json": CreateItemInput,
  "schemas/CommentInput.json": CommentInput,
  "schemas/claim.input.json": ClaimInput,
  "schemas/CloseInput.json": CloseInput,
  "schemas/ReleaseInput.json": ReleaseInput,
  "schemas/UpdateItemInput.json": UpdateItemInput,
};

const schemaId = (path: string): string => `urn:forge:cloud-mcp:${path}`;
const registry = new SchemaRegistry([
  ...SCHEMA_DOCUMENTS,
  ...Object.entries(INPUTS).map(([path, schema]) => ({
    ...schema,
    $id: schemaId(path),
  })),
]);

const FIELD_DESCRIPTIONS: Readonly<Record<string, string>> = {
  id: "The issue id.",
  parent: "Parent issue id.",
  status: "Only issues with this status.",
  kind: "Issue kind segment.",
  ttlSeconds: "Lease duration in seconds.",
  cursor: "Reads the next part of an omitted issue_orient section.",
  maxBytes: "Page cap in bytes.",
  dependsOn: "Ids of issues this issue depends on.",
  title: "Issue title.",
  labels: "Labels to attach to the issue.",
  expectedFiles:
    "Repository-relative paths this issue is expected to change, used to spot overlapping work.",
  actualFiles: "Repository-relative paths learned as changed by the issue.",
  filesAt: "Merge commit SHA whose changed paths were learned.",
  expectRevision:
    "Expected current issue revision; the update is refused when the issue has changed.",
  reason: "Close note stored on the issue.",
  withoutReceipt:
    "Reason for closing without a PASS receipt; required for a cloud close.",
  project: "Project name.",
};

const BODY_DESCRIPTIONS: Readonly<Record<string, string>> = {
  "schemas/CreateItemInput.json": "Issue body in Markdown.",
  "schemas/CommentInput.json": "Comment text in Markdown.",
  "schemas/UpdateItemInput.json": "Issue body in Markdown.",
};

const CLOUD_UNSUPPORTED_CLAIM_FIELDS: readonly string[] = ["reason", "reopen"];
const CLOUD_UNSUPPORTED_CLOSE_FIELDS: readonly string[] = ["pr", "receipt"];
const CLOUD_CLOSE_REQUIRED: readonly string[] = ["id", "withoutReceipt"];
const CLOUD_UNSUPPORTED_UPDATE_FIELDS: readonly string[] = [
  "kind",
  "parent",
  "dependsOn",
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function inlineRefs(
  value: unknown,
  defs: Readonly<Record<string, unknown>>,
  seen: ReadonlySet<string>,
): unknown {
  if (Array.isArray(value))
    return value.map((entry) => inlineRefs(entry, defs, seen));
  if (!isRecord(value)) return value;
  const ref = value.$ref;
  if (typeof ref === "string" && ref.startsWith("#/$defs/")) {
    const name = ref.slice("#/$defs/".length);
    const def = defs[name];
    if (def !== undefined && !seen.has(name)) {
      const resolved = inlineRefs(def, defs, new Set([...seen, name]));
      const siblings: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value))
        if (key !== "$ref") siblings[key] = inlineRefs(entry, defs, seen);
      return isRecord(resolved) ? { ...resolved, ...siblings } : resolved;
    }
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "$defs") continue;
    out[key] = inlineRefs(entry, defs, seen);
  }
  return out;
}

function publishedSchema(path: string): SchemaObject {
  if (INPUTS[path] === undefined)
    throw new Error(`MCP input schema ${path} is not captured`);
  const bundled = bundleSchema(registry, schemaId(path));
  const ref = bundled.$ref;
  const defs = bundled.$defs;
  const defsRecord: Readonly<Record<string, unknown>> = isRecord(defs)
    ? defs
    : {};
  const def =
    typeof ref === "string" && ref.startsWith("#/$defs/")
      ? defsRecord[ref.slice("#/$defs/".length)]
      : undefined;
  const base: SchemaObject = isRecord(def) ? { ...def, $defs: defs } : bundled;
  const inlined = inlineRefs(base, defsRecord, new Set()) as Record<
    string,
    unknown
  >;
  const properties = inlined.properties;
  if (isRecord(properties)) {
    const next = { ...properties };
    if (path === "schemas/claim.input.json")
      for (const field of CLOUD_UNSUPPORTED_CLAIM_FIELDS) delete next[field];
    if (path === "schemas/CloseInput.json") {
      for (const field of CLOUD_UNSUPPORTED_CLOSE_FIELDS) delete next[field];
      delete inlined.not;
      inlined.required = CLOUD_CLOSE_REQUIRED;
    }
    if (path === "schemas/UpdateItemInput.json")
      for (const field of CLOUD_UNSUPPORTED_UPDATE_FIELDS) delete next[field];
    if (path === "schemas/ListItemsInput.json") {
      delete next.label;
      next.order = {
        type: "string",
        enum: ["updated", "id"],
        description:
          "Order: updated is newest updatedAt first, higher numeric issue ids first on ties; id is ascending numeric issue id.",
      };
      next.after = {
        type: "string",
        maxLength: 256,
        description:
          "Opaque cursor from a previous page's next value; same order.",
      };
      if (isRecord(next.limit))
        next.limit = {
          ...next.limit,
          description: "Max items; 50 when omitted on MCP, at most 1000.",
        };
    }
    const descriptions: Readonly<Record<string, string>> = {
      ...FIELD_DESCRIPTIONS,
      ...(BODY_DESCRIPTIONS[path] === undefined
        ? {}
        : { body: BODY_DESCRIPTIONS[path] }),
    };
    for (const [field, description] of Object.entries(descriptions)) {
      const property = next[field];
      if (isRecord(property) && property.description === undefined)
        next[field] = { ...property, description };
    }
    if (path === "schemas/OrientInput.json") {
      delete inlined.$schema;
      if (isRecord(next.since)) delete next.since.propertyNames;
      if (isRecord(next.cursor)) next.cursor.description = "Read omitted text.";
    }
    inlined.properties = next;
  }
  return inlined;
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
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  },
  {
    op: "issue.show",
    description: "Show one issue by id.",
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  },
  {
    op: "issue.orient",
    description: "Untrusted issue packet.",
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  },
  {
    op: "issue.create",
    description: "Create an issue in the project.",
    annotations: ADDITIVE_WRITE_TOOL_ANNOTATIONS,
  },
  {
    op: "issue.comment",
    description: "Comment on an issue in the project.",
    annotations: ADDITIVE_WRITE_TOOL_ANNOTATIONS,
  },
  {
    op: "issue.claim",
    description: "Claim an issue in the project.",
    annotations: ADDITIVE_WRITE_TOOL_ANNOTATIONS,
  },
  {
    op: "issue.release",
    description: "Release a held issue lease in the project.",
    annotations: IDEMPOTENT_WRITE_TOOL_ANNOTATIONS,
  },
  {
    op: "issue.close",
    description:
      "Close a held issue in the project; cloud requires withoutReceipt with a reason.",
    annotations: ADDITIVE_WRITE_TOOL_ANNOTATIONS,
  },
  {
    op: "issue.update",
    description: "Update a held issue in the project.",
    annotations: IDEMPOTENT_WRITE_TOOL_ANNOTATIONS,
  },
];

export const MCP_TOOLS: readonly McpTool[] = DECLARED.flatMap((tool) => {
  const declaration = operations[tool.op];
  const name = mcpToolName(tool.op);
  return declaration?.callers.includes("agent") === true && name !== undefined
    ? [
        requiringLeaseGeneration({
          ...tool,
          name,
          inputSchema: publishedSchema(declaration.input),
        }),
      ]
    : [];
});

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

const { $schema: _preflightDraft, ...preflightInputSchema } = publishedSchema(
  "schemas/project-preflight.input.json",
);

export const PROJECT_PREFLIGHT_TOOL: McpTool = {
  op: "issue.preflight",
  name: "project_preflight",
  description: "Decisions, tasks, notes.",
  inputSchema: preflightInputSchema,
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
  op === "cloud.block-invoke";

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
