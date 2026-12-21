import {
  explicitlySelected,
  mcpObjectInput,
  selectMcpTools,
  projectMcpTool,
  type McpCandidate,
} from "../contract/mcp.ts";
import { mcpToolName, operationFromMcpToolName } from "../contract/naming.ts";
import { bundleSchema } from "../contract/schema-bundle.ts";
import {
  DIRECT_SUBSCHEMAS,
  SchemaRegistry,
  type SchemaObject,
} from "../contract/schema.ts";
import { SCHEMA_DOCUMENTS } from "../generated/schemas.ts";
import type { McpExposure } from "../generated/types.ts";
import type { McpHandlers } from "../ports/mcp-transport.ts";
import type { SurfaceCatalog } from "./catalog.ts";
import { dispatch, type CallOptions } from "./dispatch.ts";
import { discoveryOperations } from "./discovery.ts";
import { displayEnvelope } from "./result.ts";

const STANDALONE_ID = "https://mcp.invalid/schema.json";
const COMPOSITIONS: ReadonlySet<string> = new Set(["allOf", "anyOf", "oneOf"]);
const MAPS: ReadonlySet<string> = new Set(["properties", "$defs"]);
const SDK_ARRAYS = { items: true, allOf: true, anyOf: true, oneOf: true };
const SDK_MAPS = {
  $defs: true,
  definitions: true,
  properties: true,
  patternProperties: true,
  dependencies: true,
};
const SDK_LITERAL_KEYS = {
  default: true,
  enum: true,
  const: true,
  required: true,
  maximum: true,
  minimum: true,
  exclusiveMaximum: true,
  exclusiveMinimum: true,
  multipleOf: true,
  maxLength: true,
  minLength: true,
  pattern: true,
  format: true,
  maxItems: true,
  minItems: true,
  uniqueItems: true,
  maxProperties: true,
  minProperties: true,
};

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unsafeExtension(value: unknown): boolean {
  if (!isObject(value)) return false;
  if (
    typeof value.$anchor === "string" ||
    typeof value.$dynamicAnchor === "string" ||
    typeof value.$id === "string"
  )
    return true;
  return Object.entries(value).some(([key, child]) => {
    if (Array.isArray(child))
      return key in SDK_ARRAYS && child.some(unsafeExtension);
    if (key in SDK_MAPS)
      return isObject(child) && Object.values(child).some(unsafeExtension);
    return !(key in SDK_LITERAL_KEYS) && unsafeExtension(child);
  });
}

function checkExtensions(schema: unknown): void {
  if (!isObject(schema)) return;
  for (const [key, value] of Object.entries(schema)) {
    if (key.startsWith("x-") && unsafeExtension(value)) {
      throw new Error(
        "MCP schema publication refuses $anchor, $dynamicAnchor or $id inside x-* extension values",
      );
    }
    if (MAPS.has(key) && isObject(value))
      Object.values(value).forEach(checkExtensions);
    else if (COMPOSITIONS.has(key) && Array.isArray(value))
      value.forEach(checkExtensions);
    else if (DIRECT_SUBSCHEMAS.has(key)) checkExtensions(value);
  }
}

function bundle(
  candidate: McpCandidate,
  side: "input" | "output",
): SchemaObject {
  if (candidate.projectSchema !== undefined)
    return candidate.projectSchema(side);
  const schema =
    side === "input" ? candidate.inputSchema : candidate.outputSchema!;
  const id = typeof schema.$id === "string" ? schema.$id : STANDALONE_ID;
  return bundleSchema(
    new SchemaRegistry([...SCHEMA_DOCUMENTS, { ...schema, $id: id }]),
    id,
  );
}

function publishing<T>(
  name: string,
  side: "input" | "output",
  action: () => T,
): T {
  try {
    return action();
  } catch (error) {
    throw new Error(
      `MCP tool ${name} cannot publish its ${side} schema: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function trimmedSchema(schema: SchemaObject, output: boolean): SchemaObject {
  const trim = (value: unknown): unknown => {
    if (!isObject(value)) return value;
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([key]) => key !== "$schema" && !(output && key === "description"),
        )
        .map(([key, child]) => [
          key,
          DIRECT_SUBSCHEMAS.has(key)
            ? trim(child)
            : COMPOSITIONS.has(key) && Array.isArray(child)
              ? child.map(trim)
              : MAPS.has(key) && isObject(child)
                ? Object.fromEntries(
                    Object.entries(child).map(([name, entry]) => [
                      name,
                      trim(entry),
                    ]),
                  )
                : child,
        ]),
    );
  };
  return trim(schema) as SchemaObject;
}

function project(
  candidate: McpCandidate,
  side: "input" | "output",
): SchemaObject {
  return publishing(mcpToolName(candidate.op) ?? candidate.op, side, () => {
    const schema = bundle(candidate, side);
    checkExtensions(schema);
    return schema;
  });
}

function checkProjection(
  name: string,
  side: "input" | "output",
  schema: SchemaObject,
): void {
  publishing(name, side, () => {
    const root = side === "input" ? mcpObjectInput(schema) : schema;
    const registry = new SchemaRegistry([{ ...root, $id: STANDALONE_ID }]);
    bundleSchema(registry, STANDALONE_ID);
  });
}

function published(candidate: McpCandidate): McpCandidate {
  return {
    ...candidate,
    inputSchema: project(candidate, "input"),
    ...(candidate.outputSchema === undefined
      ? {}
      : { outputSchema: project(candidate, "output") }),
  };
}

/** MCP output schemas describe the shared result envelope, including failures. */
function enveloped(candidate: McpCandidate): McpCandidate {
  // The generic dispatcher already returns the target's canonical envelope.
  if (candidate.op === "catalog.call")
    return {
      ...candidate,
      outputSchema: { type: "object", ...candidate.outputSchema },
    };
  if (candidate.outputSchema === undefined) return candidate;
  const { $schema, $defs, ...result } = candidate.outputSchema;
  const local = {
    ...($schema === undefined ? {} : { $schema }),
    ...($defs === undefined ? {} : { $defs }),
  };
  return {
    ...candidate,
    outputSchema: {
      type: "object",
      ...local,
      oneOf: [
        {
          properties: {
            ok: { const: true },
            status: { const: "OK" },
            result,
          },
          required: ["ok", "op", "status", "result", "warnings"],
        },
        {
          properties: {
            ok: { const: false },
            status: { enum: ["FAIL", "INCOMPLETE"] },
            result: {},
          },
          required: ["ok", "status", "error", "warnings"],
        },
      ],
    },
  };
}

function publishable(candidate: McpCandidate): McpCandidate {
  return enveloped(published(candidate));
}

/** Core discovery tools are generated alongside the configured operation budget. */
export function createMcpHandlers(
  catalog: SurfaceCatalog,
  exposure: McpExposure = {},
  options: Omit<CallOptions, "caller"> = {},
): McpHandlers {
  if (
    exposure.budget !== undefined &&
    (!Number.isSafeInteger(exposure.budget) || exposure.budget < 0)
  )
    throw new RangeError("MCP budget must be a non-negative safe integer.");
  const catalogCandidates = catalog.list();
  const selected = selectMcpTools(catalogCandidates, exposure);
  const byName = new Map(
    selected.tools.map((tool) => [
      tool.name,
      catalogCandidates.find((c) => {
        const name = mcpToolName(c.op, exposure.toolPrefix);
        return name === tool.name;
      }),
    ]),
  );
  // Discovery ignores the direct-tool budget. Keep unadmitted names callable so
  // the runtime can return ADMISSION_REQUIRED; visible() still hides their metadata.
  const reachable = new Set(
    selectMcpTools(
      catalogCandidates.map((candidate) => ({ ...candidate, admitted: true })),
      { ...exposure, budget: 0 },
    ).overflow,
  );
  const exposed = catalogCandidates.filter((candidate) =>
    reachable.has(candidate.op),
  );
  const diagnose = (op: string) =>
    !exposure.readOnly && explicitlySelected(op, exposure.expose ?? [])
      ? catalog.diagnose?.(op)
      : undefined;
  const restricted: SurfaceCatalog = {
    list: () => exposed,
    isForegroundOnly(op) {
      const entry = catalogCandidates.find((candidate) => candidate.op === op);
      return entry
        ? entry.declaration.foregroundOnly === true
        : catalog.isForegroundOnly?.(op) === true;
    },
    diagnose,
    invoke: (request, signal, invokeOptions) =>
      catalog.invoke(request, signal, invokeOptions),
    ...(catalog.admit === undefined
      ? {}
      : {
          admit: (blockId, op, dryRun, input) =>
            catalog.admit!(blockId, op, dryRun, input),
        }),
  };
  const listed = (candidate: McpCandidate, prefix?: string) => {
    const tool = projectMcpTool(publishable(candidate), prefix);
    if (tool === undefined) return [];
    const trimmed = {
      ...tool,
      inputSchema: trimmedSchema(tool.inputSchema, false),
      ...(tool.outputSchema === undefined
        ? {}
        : { outputSchema: trimmedSchema(tool.outputSchema, true) }),
    };
    checkProjection(trimmed.name, "input", trimmed.inputSchema);
    if (trimmed.outputSchema !== undefined)
      checkProjection(trimmed.name, "output", trimmed.outputSchema);
    return [trimmed];
  };
  const coreTools = discoveryOperations.flatMap((entry) => {
    if (!exposure.readOnly || entry.declaration.effects.length === 0)
      return [entry];
    return entry.op === "catalog.call"
      ? [{ ...entry, declaration: { ...entry.declaration, effects: [] } }]
      : [];
  });
  return {
    listTools: () => [
      ...selected.tools.flatMap((tool) => {
        const candidate = byName.get(tool.name);
        return candidate === undefined
          ? []
          : listed(candidate, exposure.toolPrefix);
      }),
      ...coreTools.flatMap((entry) => listed(entry)),
    ],
    callTool: async (name, args, signal) => {
      const call = signal === undefined ? options : { ...options, signal };
      const core = coreTools.find(
        (entry) =>
          entry.declaration.callers.includes("agent") &&
          name === mcpToolName(entry.op),
      );
      if (core !== undefined) {
        return dispatch(restricted, core.op, args, {
          ...call,
          caller: "agent",
          cacheReplies: true,
          ...(exposure.readOnly === undefined
            ? {}
            : { readOnly: exposure.readOnly }),
        });
      }
      const candidate = byName.get(name);
      const op = operationFromMcpToolName(name, exposure.toolPrefix);
      if (!candidate && op !== undefined) {
        const error = diagnose(op);
        if (error)
          return displayEnvelope({
            ok: false,
            op,
            status: "FAIL",
            error,
            warnings: [],
          });
      }
      return candidate === undefined
        ? undefined
        : dispatch(catalog, candidate.op, args, {
            ...call,
            caller: "agent",
            cacheReplies: true,
            ...(exposure.readOnly === undefined
              ? {}
              : { readOnly: exposure.readOnly }),
          });
    },
  };
}
