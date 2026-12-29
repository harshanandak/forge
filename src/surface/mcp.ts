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
import { formerTarget, warnFormer, type SurfaceCatalog } from "./catalog.ts";
import {
  dispatch,
  type CallOptions,
  type CatalogCallPolicy,
} from "./dispatch.ts";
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

function shareParts(
  root: SchemaObject,
  reserved: ReadonlyMap<string, unknown>,
): SchemaObject {
  const defs: Record<string, unknown> = { ...(root.$defs as SchemaObject) };
  let index = 0;
  let result = root;
  for (;;) {
    const groups = new Map<string, Record<string, unknown>[]>();
    const active = new Set<string>();
    const done = new Set<string>();
    let unsafe = false;
    const visit = (part: unknown, depth = 0): void => {
      if (!isObject(part)) return;
      if (depth > 32) {
        unsafe = true;
        return;
      }
      if (typeof part.$ref === "string") {
        const name = part.$ref.slice("#/$defs/".length);
        if (!part.$ref.startsWith("#/$defs/") || active.has(name))
          unsafe = true;
        else if (!done.has(name)) {
          active.add(name);
          visit(defs[name], depth + 1);
          active.delete(name);
          done.add(name);
        }
      }
      const next = (child: unknown) => visit(child, depth + 1);
      for (const [key, value] of Object.entries(part)) {
        if (DIRECT_SUBSCHEMAS.has(key)) next(value);
        else if (COMPOSITIONS.has(key) && Array.isArray(value))
          value.forEach(next);
        else if (key !== "$defs" && MAPS.has(key) && isObject(value))
          Object.values(value).forEach(next);
      }
      if (!depth || (part.$ref && Object.keys(part).length === 1)) return;
      const key = JSON.stringify(part, (_, value: unknown) =>
        isObject(value)
          ? Object.fromEntries(
              Object.keys(value)
                .sort()
                .map((k) => [k, value[k]]),
            )
          : value,
      );
      const entries = groups.get(key);
      if (entries) entries.push(part);
      else groups.set(key, [part]);
    };
    visit(result);
    if (unsafe) return result;
    while (reserved.has(index.toString(36))) index++;
    const name = (index++).toString(36);
    const ref = { $ref: `#/$defs/${name}` };
    const bytes = (s: string) => new TextEncoder().encode(s).length;
    const cost = bytes(JSON.stringify(ref));
    const overhead = bytes(
      result.$defs ? `,"${name}":` : `,"$defs":{"${name}":}`,
    );
    const best = [...groups]
      .filter(([, parts]) => parts.length > 1)
      .map(([key, parts]) => ({ key, parts, size: bytes(key) }))
      .filter(
        ({ size, parts }) => (size - cost) * parts.length > size + overhead,
      )
      .sort((a, b) => b.size - a.size || (a.key < b.key ? -1 : 1))[0];
    if (!best) return result;
    defs[name] = { ...best.parts[0] };
    for (const part of best.parts) {
      for (const key of Object.keys(part)) delete part[key];
      Object.assign(part, ref);
    }
    result = { ...root, $defs: defs };
  }
}

function trimmedSchema(schema: SchemaObject, output: boolean): SchemaObject {
  const single = new Set<string>();
  const seen = new Set<string>();
  const definitions = new Map(Object.entries(schema.$defs ?? {}));
  let inlining = false;
  let tooDeep = false;
  const trim = (value: unknown, depth = 0): unknown => {
    if (!isObject(value)) return value;
    if (inlining && depth > 32) {
      tooDeep = true;
      return value;
    }
    const ref = value.$ref;
    if (typeof ref === "string" && ref.startsWith("#/$defs/")) {
      const name = ref.slice("#/$defs/".length);
      if (inlining) {
        if (single.has(name)) return trim(definitions.get(name), depth + 1);
      } else {
        if (seen.has(name)) single.delete(name);
        else if (Object.keys(value).length === 1 && definitions.has(name))
          single.add(name);
        seen.add(name);
      }
    }
    const visit = (child: unknown) => trim(child, depth + 1);
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([key]) => key !== "$schema" && !(output && key === "description"),
        )
        .map(([key, child]) => [
          key,
          DIRECT_SUBSCHEMAS.has(key)
            ? visit(child)
            : COMPOSITIONS.has(key) && Array.isArray(child)
              ? child.map(visit)
              : MAPS.has(key) && isObject(child)
                ? Object.fromEntries(
                    Object.entries(child)
                      .filter(
                        ([name]) =>
                          !inlining || key !== "$defs" || !single.has(name),
                      )
                      .map(([name, entry]) => [name, visit(entry)]),
                  )
                : child,
        ]),
    );
  };
  const original = trim(schema) as SchemaObject;
  if (single.size === 0) return shareParts(original, definitions);
  inlining = true;
  const compact = trim(schema) as SchemaObject;
  if (tooDeep) return original;
  if (single.size !== definitions.size) return shareParts(compact, definitions);
  const { $defs, ...root } = compact;
  return shareParts(root, definitions);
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

export function publishable(candidate: McpCandidate): McpCandidate {
  return enveloped(published(candidate));
}

export interface McpHandlerOptions extends Omit<CallOptions, "caller"> {
  readonly compactOperations?: readonly string[];
}

/** Core discovery tools are generated alongside the configured operation budget. */
export function createMcpHandlers(
  catalog: SurfaceCatalog,
  exposure: McpExposure = {},
  options: McpHandlerOptions = {},
): McpHandlers {
  if (
    exposure.budget !== undefined &&
    (!Number.isSafeInteger(exposure.budget) || exposure.budget < 0)
  )
    throw new RangeError("MCP budget must be a non-negative safe integer.");
  if (
    exposure.profile !== undefined &&
    exposure.profile !== "legacy" &&
    exposure.profile !== "compact"
  )
    throw new RangeError(
      `Unknown MCP profile: ${String(exposure.profile)}. Expected "legacy" or "compact".`,
    );
  const { compactOperations, ...callOptions } = options;
  const compact = exposure.profile === "compact";
  const catalogCandidates = catalog.list();
  const compactSet = new Set(compact ? (compactOperations ?? []) : []);
  const selectionCandidates = compact
    ? catalogCandidates.filter(
        (candidate) =>
          compactSet.has(candidate.declaredOp ?? candidate.op) &&
          (candidate.builtin === true ||
            (exposure.expose !== undefined &&
              explicitlySelected(candidate.op, exposure.expose))),
      )
    : catalogCandidates;
  const selectionExposure =
    compact && exposure.expose === undefined
      ? { ...exposure, expose: selectionCandidates.map(({ op }) => op) }
      : exposure;
  const selected = selectMcpTools(selectionCandidates, selectionExposure);
  const byName = new Map(
    selected.tools.map((tool) => [
      tool.name,
      catalogCandidates.find((c) => {
        const name = mcpToolName(c.op, exposure.toolPrefix);
        return name === tool.name;
      }),
    ]),
  );
  const listedNameByOp = new Map<string, string>();
  for (const entry of discoveryOperations) {
    const name = mcpToolName(entry.op);
    if (entry.declaration.callers.includes("agent") && name !== undefined)
      listedNameByOp.set(entry.op, name);
  }
  for (const tool of selected.tools) {
    const candidate = byName.get(tool.name);
    if (candidate !== undefined) listedNameByOp.set(candidate.op, tool.name);
  }
  // Discovery ignores the direct-tool budget. Keep unadmitted names callable so
  // the runtime can return ADMISSION_REQUIRED; visible() still hides their metadata.
  const reachable = new Set(
    selectMcpTools(
      catalogCandidates.map((candidate) => ({ ...candidate, admitted: true })),
      { ...exposure, budget: 0 },
    ).overflow,
  );
  if (compact) {
    for (const op of [...listedNameByOp.keys(), ...selected.overflow])
      reachable.add(op);
  }
  const exposed = catalogCandidates.filter((candidate) =>
    reachable.has(candidate.op),
  );
  const catalogCallPolicy: CatalogCallPolicy | undefined = compact
    ? {
        refuseWrite: (target) => {
          const toolName = listedNameByOp.get(target.op);
          return {
            code: "UNAVAILABLE",
            message: `Operation ${target.op} declares effects and cannot run through catalog.call under the compact MCP profile.`,
            retry: "never",
            repair:
              toolName !== undefined
                ? `Call the typed tool ${toolName} directly.`
                : `Set mcp.profile to legacy in .forge/config.yaml and reconnect to call ${target.op}.`,
          };
        },
        callHint: (entry) => {
          if (entry.op.startsWith("catalog.")) return entry.op;
          if (entry.declaration.effects.length === 0)
            return `catalog.call { op: "${entry.op}" }`;
          return (
            listedNameByOp.get(entry.op) ??
            "set mcp.profile to legacy and reconnect"
          );
        },
      }
    : undefined;
  const diagnose = (op: string) =>
    !exposure.readOnly && explicitlySelected(op, exposure.expose ?? [])
      ? catalog.diagnose?.(op)
      : undefined;
  const restricted: SurfaceCatalog = {
    list: () => exposed,
    isForegroundOnly(op) {
      const entry =
        catalogCandidates.find((candidate) => candidate.op === op) ??
        formerTarget(catalogCandidates, op);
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
    ...(catalog.disabledBlockHint === undefined
      ? {}
      : { disabledBlockHint: (noun) => catalog.disabledBlockHint!(noun) }),
    ...(catalog.declaresOperation === undefined
      ? {}
      : { declaresOperation: (op) => catalog.declaresOperation!(op) }),
  };
  const listed = (candidate: McpCandidate, prefix?: string) => {
    const tool = projectMcpTool(publishable(candidate), prefix);
    if (tool === undefined) return [];
    const { outputSchema, ...withoutOutput } = tool;
    const omitOutput = compact || candidate.op === "catalog.batch";
    const trimmed = {
      ...(omitOutput ? withoutOutput : tool),
      inputSchema: trimmedSchema(tool.inputSchema, false),
      ...(outputSchema === undefined || omitOutput
        ? {}
        : { outputSchema: trimmedSchema(outputSchema, true) }),
    };
    checkProjection(trimmed.name, "input", trimmed.inputSchema);
    if (trimmed.outputSchema !== undefined)
      checkProjection(trimmed.name, "output", trimmed.outputSchema);
    return [trimmed];
  };
  const coreTools = discoveryOperations.flatMap((entry) => {
    if (entry.op === "catalog.batch" && !options.batch) return [];
    if (entry.op === "catalog.call" && (exposure.readOnly || compact))
      return [{ ...entry, declaration: { ...entry.declaration, effects: [] } }];
    return exposure.readOnly && entry.declaration.effects.length > 0
      ? []
      : [entry];
  });
  return {
    listTools: () => [
      ...selected.tools.flatMap((tool) => {
        const candidate = byName.get(tool.name);
        return candidate === undefined
          ? []
          : listed(candidate, exposure.toolPrefix);
      }),
      ...coreTools
        .filter((entry) => entry.op !== "catalog.batch")
        .flatMap((entry) => listed(entry)),
      ...coreTools
        .filter((entry) => entry.op === "catalog.batch")
        .flatMap((entry) => listed(entry)),
    ],
    callTool: async (name, args, signal) => {
      const call =
        signal === undefined ? callOptions : { ...callOptions, signal };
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
          ...(catalogCallPolicy === undefined ? {} : { catalogCallPolicy }),
        });
      }
      const op = operationFromMcpToolName(name, exposure.toolPrefix);
      const former = formerTarget(catalogCandidates, op);
      const candidate = byName.get(
        former ? (mcpToolName(former.op, exposure.toolPrefix) ?? "") : name,
      );
      if (!candidate && former) return undefined;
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
        : warnFormer(
            await dispatch(catalog, candidate.op, args, {
              ...call,
              caller: "agent",
              cacheReplies: true,
              ...(exposure.readOnly === undefined
                ? {}
                : { readOnly: exposure.readOnly }),
            }),
            former,
          );
    },
  };
}
