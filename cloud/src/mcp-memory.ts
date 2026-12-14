import manifest from "../../src/blocks/memory/forge.block.json" with { type: "json" };
import AddInput from "../../src/blocks/memory/schemas/add.input.json" with { type: "json" };
import Defs from "../../src/blocks/memory/schemas/defs.json" with { type: "json" };
import ListInput from "../../src/blocks/memory/schemas/list.input.json" with { type: "json" };
import ProposeInput from "../../src/blocks/memory/schemas/propose.input.json" with { type: "json" };
import SearchInput from "../../src/blocks/memory/schemas/search.input.json" with { type: "json" };
import ShowInput from "../../src/blocks/memory/schemas/show.input.json" with { type: "json" };
import { mcpToolName } from "../../src/contract/naming.ts";
import { bundleSchema } from "../../src/contract/schema-bundle.ts";
import {
  SchemaRegistry,
  type SchemaObject,
} from "../../src/contract/schema.ts";
import { SCHEMA_DOCUMENTS } from "../../src/generated/schemas.ts";
import {
  ADDITIVE_WRITE_TOOL_ANNOTATIONS,
  READ_ONLY_TOOL_ANNOTATIONS,
} from "./mcp-annotations.ts";
import type { McpTool } from "./mcp-read.ts";

const INPUTS: Readonly<Record<string, SchemaObject>> = {
  "schemas/add.input.json": AddInput,
  "schemas/search.input.json": SearchInput,
  "schemas/show.input.json": ShowInput,
  "schemas/propose.input.json": ProposeInput,
  "schemas/list.input.json": ListInput,
};

const schemaId = (path: string): string =>
  `https://forge.local/cloud-mcp/${path}`;
const registry = new SchemaRegistry([
  ...SCHEMA_DOCUMENTS,
  { ...Defs, $id: schemaId("schemas/defs.json") },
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

const MEMORY_LIST_INPUT_SCHEMA: SchemaObject = {
  type: "object",
  properties: {
    kind: {
      type: "string",
      enum: ["note", "brainstorm"],
      description: "Only memory notes of this kind.",
    },
    scope: {
      type: "string",
      minLength: 1,
      maxLength: 64,
      pattern: "^[a-z0-9][a-z0-9._:/-]*$",
      description: "Only memory notes in exactly this scope.",
    },
    tag: {
      type: "string",
      minLength: 1,
      maxLength: 40,
      pattern: "^[a-z0-9][a-z0-9._:-]*$",
      description: "Only memory notes that carry this tag.",
    },
    after: {
      type: "string",
      maxLength: 256,
      description:
        "Continue after this opaque cursor from a previous page's next value.",
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: 1000,
      description:
        "Maximum number of memory notes to return; 50 when omitted on MCP, at most 1000.",
    },
  },
  additionalProperties: false,
};

const DECISION_SHOW_INPUT_SCHEMA: SchemaObject = {
  type: "object",
  properties: {
    id: {
      type: "string",
      minLength: 7,
      maxLength: 20,
      pattern: "^ADR-[0-9]{3,16}$",
      description: "The decision id, for example ADR-001.",
    },
  },
  required: ["id"],
  additionalProperties: false,
};

const DECLARED: readonly {
  readonly op: string;
  readonly description: string;
  readonly readOnly: boolean;
  readonly fields: readonly string[];
  readonly inputSchema?: SchemaObject;
}[] = [
  {
    op: "memory.add",
    description:
      "Add a note to the project's cloud memory. A brainstorm note is a dated compression of a raw trail: pass kind brainstorm with its date and the raw trail it rests on.",
    readOnly: false,
    fields: ["text", "kind", "date", "scope", "tags", "links", "rawTrail"],
  },
  {
    op: "memory.search",
    description:
      "Search the project's cloud memory notes by keywords. Returns matching notes with scores, newest first among equal scores.",
    readOnly: true,
    fields: ["query", "scope", "tag", "limit"],
  },
  {
    op: "memory.list",
    description:
      "List the project's cloud memory notes newest first, with optional kind, scope and tag filters.",
    readOnly: true,
    fields: [],
    inputSchema: MEMORY_LIST_INPUT_SCHEMA,
  },
  {
    op: "memory.show",
    description:
      "Show one cloud memory note by id, for example note-3. Qualified device/note-3 and project/<id>/note-3 ids map to this project's note-3.",
    readOnly: true,
    fields: ["id"],
  },
  {
    op: "decision.propose",
    description:
      "Propose a decision in the project with its reasoning chain: premises, assumptions, evidence, rejected alternatives, the trigger that would reopen it, and a link to the raw trail.",
    readOnly: false,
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
    readOnly: true,
    fields: ["status", "after", "limit", "order"],
  },
  {
    op: "decision.show",
    description:
      "Show one decision in the project by id, including its full text and reasoning chain.",
    readOnly: true,
    fields: [],
    inputSchema: DECISION_SHOW_INPUT_SCHEMA,
  },
];

const NOTE_ID_DESCRIPTION =
  "A note id in this project, for example note-3. Qualified device/note-3 and project/<id>/note-3 ids map to this project's note-3; output ids are bare.";

const CLOUD_FIELDS: Readonly<
  Record<string, Readonly<Record<string, Readonly<Record<string, unknown>>>>>
> = {
  "memory.add": {
    scope: {
      description:
        "A label that groups notes, for example repo:forge. Leave it out or send null for an unscoped note.",
    },
    tags: { description: "Tags for filtering this note." },
    links: { description: "Ids of related notes in this project." },
  },
  "memory.show": { id: { description: NOTE_ID_DESCRIPTION } },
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
    status: { description: "Only decisions with this status." },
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

export const MEMORY_TOOLS: readonly McpTool[] = DECLARED.flatMap((tool) => {
  const name = mcpToolName(tool.op);
  if (name === undefined) return [];
  const annotations = tool.readOnly
    ? READ_ONLY_TOOL_ANNOTATIONS
    : ADDITIVE_WRITE_TOOL_ANNOTATIONS;
  if (tool.inputSchema !== undefined)
    return [
      {
        op: tool.op,
        name,
        description: tool.description,
        annotations,
        inputSchema: tool.inputSchema,
      },
    ];
  const declaration = operations[tool.op];
  return declaration?.callers.includes("agent") === true
    ? [
        {
          op: tool.op,
          name,
          description: tool.description,
          annotations,
          inputSchema: withCloudFields(
            tool.op,
            narrowed(publishedSchema(declaration.input), tool.fields),
          ),
        },
      ]
    : [];
});

export const MEMORY_TOOL_OPS: ReadonlySet<string> = new Set(
  MEMORY_TOOLS.map((tool) => tool.op),
);
