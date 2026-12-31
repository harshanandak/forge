import type { MemoryFamily } from "../../hosted/families.ts";
import manifest from "./forge.block.json" with { type: "json" };
import AddInput from "./schemas/add.input.json" with { type: "json" };
import Defs from "./schemas/defs.json" with { type: "json" };
import ListInput from "./schemas/list.input.json" with { type: "json" };
import ProposeInput from "./schemas/propose.input.json" with { type: "json" };
import ProposeForgetInput from "./schemas/propose-forget.input.json" with { type: "json" };
import SearchInput from "./schemas/search.input.json" with { type: "json" };
import ShowInput from "./schemas/show.input.json" with { type: "json" };
import { mcpToolName } from "../../contract/naming.ts";
import { bundleSchema } from "../../contract/schema-bundle.ts";
import {
  validateWithSchema,
  SchemaRegistry,
  type SchemaObject,
} from "../../contract/schema.ts";
import { SCHEMA_DOCUMENTS } from "../../generated/schemas.ts";
import {
  ADDITIVE_WRITE_TOOL_ANNOTATIONS,
  IDEMPOTENT_WRITE_TOOL_ANNOTATIONS,
  READ_ONLY_TOOL_ANNOTATIONS,
  type McpToolAnnotations,
} from "../../contract/mcp-annotations.ts";
import type { McpTool } from "../../contract/mcp-annotations.ts";

const INPUTS: Readonly<Record<string, SchemaObject>> = {
  "schemas/add.input.json": AddInput,
  "schemas/search.input.json": SearchInput,
  "schemas/show.input.json": ShowInput,
  "schemas/propose.input.json": ProposeInput,
  "schemas/propose-forget.input.json": ProposeForgetInput,
  "schemas/list.input.json": ListInput,
};

const schemaId = (path: string): string =>
  `https://forge.local/cloud-mcp/${path}`;
const registry = new SchemaRegistry([
  ...SCHEMA_DOCUMENTS,
  {
    ...Defs,
    $id: schemaId("schemas/defs.json"),
    $defs: {
      ...Defs.$defs,
      NoteRef: {
        type: "string",
        pattern: "^(?:(?:device|project/[0-9a-f]{16})/)?note-[0-9]{1,9}$",
        maxLength: 40,
        description:
          "A note id. A bare note-3 means device/note-3; outputs are qualified.",
      },
    },
  },
  ...Object.entries(INPUTS).map(([path, schema]) => ({
    ...schema,
    $id: schemaId(path),
  })),
]);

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
  return inlineRefs(base, defsRecord, new Set()) as SchemaObject;
}

const operations = manifest.operations as unknown as Readonly<
  Record<
    string,
    { readonly callers: readonly string[]; readonly input: string }
  >
>;

const DECLARED: readonly {
  readonly op: string;
  readonly description: string;
  readonly annotations: McpToolAnnotations;
  readonly fields: readonly string[];
}[] = [
  {
    op: "memory.add",
    description:
      "Add a note to the project's cloud memory. A brainstorm note is a dated compression of a raw trail: pass kind brainstorm with its date and the raw trail it rests on.",
    annotations: ADDITIVE_WRITE_TOOL_ANNOTATIONS,
    fields: [
      "text",
      "level",
      "kind",
      "date",
      "scope",
      "tags",
      "links",
      "rawTrail",
    ],
  },
  {
    op: "memory.search",
    description: "Search cloud memory notes by keywords.",
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    fields: ["query", "scope", "tag", "limit"],
  },
  {
    op: "memory.show",
    description: "Show one cloud memory note by id.",
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    fields: ["id"],
  },
  {
    op: "memory.propose-forget",
    description:
      "Propose forgetting a cloud note; this does not delete or hide it, and the owner decides. withdraw: true removes the proposal.",
    annotations: IDEMPOTENT_WRITE_TOOL_ANNOTATIONS,
    fields: ["id", "withdraw"],
  },
  {
    op: "decision.propose",
    description:
      "Propose a decision in the project with its reasoning chain: premises, assumptions, evidence, rejected alternatives, the trigger that would reopen it, and a link to the raw trail.",
    annotations: ADDITIVE_WRITE_TOOL_ANNOTATIONS,
    fields: [
      "title",
      "text",
      "consequences",
      "premises",
      "assumptions",
      "evidence",
      "rejectedAlternatives",
      "revisitTrigger",
      "rawTrail",
    ],
  },
  {
    op: "decision.list",
    description:
      "List the project's decisions with their reasoning chains, oldest first unless order is newest.",
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    fields: ["status", "after", "limit", "order"],
  },
];

const NOTE_ID_DESCRIPTION =
  "A note id in this project, for example note-3. Qualified device/note-3 and project/<id>/note-3 ids map to this project's note-3; output ids are bare.";

const CLOUD_FIELDS: Readonly<
  Record<string, Readonly<Record<string, Readonly<Record<string, unknown>>>>>
> = {
  "memory.add": {
    level: {
      enum: ["project"],
      description: "Cloud notes always belong to the project.",
    },
    scope: {
      description:
        "A label that groups notes, for example repo:forge. Leave it out or send null for an unscoped note.",
    },
    tags: { description: "Tags for filtering this note." },
    links: { description: "Ids of related notes in this project." },
  },
  "memory.show": { id: { description: NOTE_ID_DESCRIPTION } },
  "memory.propose-forget": {
    id: { description: NOTE_ID_DESCRIPTION },
    withdraw: {
      description:
        "Set true to remove an existing deletion proposal; omitted or false proposes the note.",
    },
  },
  "memory.search": {
    query: { description: "Keywords to match against note text." },
    tag: { description: "Only notes that carry this tag." },
  },
  "decision.propose": {
    title: { description: "Short title of the decision." },
    text: { description: "The decision itself, stated plainly." },
    consequences: { description: "What follows from adopting the decision." },
  },
  "decision.list": {
    status: {
      enum: ["proposed", "adopted"],
      description: "Only decisions with this status.",
    },
    after: {
      description:
        "Continue from this decision number: the next value of the previous page, read in the same order.",
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: 200,
      description: "At most this many decisions; 50 when absent on MCP.",
    },
    order: {
      type: "string",
      enum: ["oldest", "newest"],
      description: "oldest (default) or newest decision number first.",
    },
  },
};

function withCloudFields(op: string, schema: SchemaObject): SchemaObject {
  const fields = CLOUD_FIELDS[op];
  const properties = schema.properties;
  if (fields === undefined || !isRecord(properties)) return schema;
  const next: Record<string, unknown> = { ...properties };
  for (const [field, patch] of Object.entries(fields)) {
    const current = next[field];
    next[field] = isRecord(current) ? { ...current, ...patch } : patch;
    const items = isRecord(current) ? current.items : undefined;
    if (field === "links" && isRecord(items))
      (next[field] as Record<string, unknown>).items = {
        ...items,
        description: NOTE_ID_DESCRIPTION,
      };
  }
  return { ...schema, properties: next };
}

function narrowed(
  schema: SchemaObject,
  fields: readonly string[],
): SchemaObject {
  const { if: _if, then: _then, else: _else, ...rest } = schema;
  const properties =
    typeof schema.properties === "object" &&
    schema.properties !== null &&
    !Array.isArray(schema.properties)
      ? (schema.properties as Readonly<Record<string, unknown>>)
      : {};
  const picked: Record<string, unknown> = {};
  for (const field of fields)
    if (Object.hasOwn(properties, field)) picked[field] = properties[field];
  const required = Array.isArray(schema.required)
    ? schema.required.filter(
        (entry): entry is string =>
          typeof entry === "string" && fields.includes(entry),
      )
    : [];
  return {
    ...rest,
    properties: picked,
    ...(required.length === 0 ? {} : { required }),
  };
}

const MEMORY_TOOLS: readonly McpTool[] = DECLARED.flatMap((tool) => {
  const declaration = operations[tool.op];
  const name = mcpToolName(tool.op);
  return declaration?.callers.includes("agent") === true && name !== undefined
    ? [
        {
          op: tool.op,
          name,
          description: tool.description,
          annotations: tool.annotations,
          inputSchema: withCloudFields(
            tool.op,
            narrowed(publishedSchema(declaration.input), tool.fields),
          ),
        },
      ]
    : [];
});

import * as records from "./hosted-records.ts";
import { defineHostedFamily } from "../../contract/hosted-records.ts";
import type { OperationDeclaration } from "../../generated/types.ts";
const memoryOperations: Readonly<Record<string, OperationDeclaration>> =
  manifest.operations as unknown as Readonly<
    Record<string, OperationDeclaration>
  >;
const memoryCommands: readonly string[] = [
  ...DECLARED.map((tool) => tool.op),
  "cloud.memory-list",
  "cloud.decision-show",
];
const validRelayedApproval = (value: unknown): boolean =>
  validateWithSchema(Defs.$defs.RelayedApproval, value).length === 0;

export const hostedMemory: MemoryFamily = defineHostedFamily({
  operations: memoryOperations,
  commands: memoryCommands,
  tools: MEMORY_TOOLS,
  slotValid: records.memorySlotValid,
  validRelayedApproval,
  actions: {
    "memory.add": {
      validate: records.validateNoteInput,
      id: records.cloudNoteId,
      effect: records.noteEffect,
      event: records.noteEvent,
      outcomeValid: records.noteOutcomeValid,
      scope: records.SCOPE,
      tag: records.TAG,
    },
    "memory.propose-forget": {
      validate: records.validateForgetInput,
      id: records.cloudNoteId,
      effect: records.forgetEffect,
      event: records.forgetEvent,
      outcomeValid: records.forgetOutcomeValid,
    },
    "decision.propose": {
      validate: records.validateDecisionInput,
      id: records.decisionId,
      effect: records.decisionEffect,
      event: records.decisionEvent,
      outcomeValid: records.decisionOutcomeValid,
      number: records.decisionNumber,
      revision: records.decisionRevision,
    },
  },
});
