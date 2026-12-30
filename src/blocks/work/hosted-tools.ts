import manifest from "./forge.block.json" with { type: "json" };
import ClaimInput from "./schemas/claim.input.json" with { type: "json" };
import CloseInput from "./schemas/CloseInput.json" with { type: "json" };
import CommentInput from "./schemas/CommentInput.json" with { type: "json" };
import CreateItemInput from "./schemas/CreateItemInput.json" with { type: "json" };
import ItemRef from "./schemas/ItemRef.json" with { type: "json" };
import ListItemsInput from "./schemas/ListItemsInput.json" with { type: "json" };
import OrientInput from "./schemas/OrientInput.json" with { type: "json" };
import PreflightInput from "./schemas/project-preflight.input.json" with { type: "json" };
import ReleaseInput from "./schemas/ReleaseInput.json" with { type: "json" };
import UpdateItemInput from "./schemas/UpdateItemInput.json" with { type: "json" };
import { mcpToolName } from "../../contract/naming.ts";
import { bundleSchema } from "../../contract/schema-bundle.ts";
import { SchemaRegistry, type SchemaObject } from "../../contract/schema.ts";
import { SCHEMA_DOCUMENTS } from "../../generated/schemas.ts";
import {
  READ_ONLY_TOOL_ANNOTATIONS,
  ADDITIVE_WRITE_TOOL_ANNOTATIONS,
  IDEMPOTENT_WRITE_TOOL_ANNOTATIONS,
  type McpTool,
} from "../../contract/mcp-annotations.ts";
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
  const inlined = inlineRefs(base, defsRecord, new Set());
  if (!isRecord(inlined)) throw new Error(path);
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

import { validateOperationDeclaration } from "../../generated/validators.ts";
import type { OperationDeclaration } from "../../generated/types.ts";
function checkedOperations(
  raw: Record<string, unknown>,
): asserts raw is Record<string, OperationDeclaration> {
  for (const [name, value] of Object.entries(raw))
    if (!validateOperationDeclaration(value).ok) throw new Error(name);
}
const raw: Record<string, unknown> = manifest.operations;
checkedOperations(raw);
export const operations: Record<string, OperationDeclaration> = raw;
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
        {
          ...tool,
          name,
          inputSchema: publishedSchema(declaration.input),
        },
      ]
    : [];
});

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
