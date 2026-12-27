import { secretShape } from "../../src/blocks/agent-config/secrets.ts";
import { parseJsonWithUniqueNames } from "../../src/contract/json-unique-names.ts";
import { PACKAGE_NAME } from "../../src/contract/naming.ts";
import {
  DIRECT_SUBSCHEMAS,
  isSchemaObject,
  schemaBudget,
  SchemaRegistry,
  type SchemaObject,
} from "../../src/contract/schema.ts";
import { parseUntrustedJson } from "../../src/contract/untrusted.ts";
import { canonicalJson, digestValue } from "../../src/core/config/pointer.ts";
import { SCHEMA_DOCUMENTS } from "../../src/generated/schemas.ts";

export interface Found {
  readonly name: string;
  readonly description?: string;
  readonly input: SchemaObject;
  readonly output: SchemaObject | "unknown";
  readonly effects: readonly string[];
  readonly effectsComplete: boolean;
}
export interface Endpoint extends Found {
  readonly operation: string;
  readonly args?: readonly (string | { readonly input: string })[];
  readonly callers: readonly string[];
  readonly timeoutMs: number;
  readonly fingerprint: string;
}
export interface Tool<T extends Found> {
  readonly kind: "mcp" | "cli";
  readonly source: Readonly<Record<"name" | "version" | "integrity", string>>;
  readonly endpoints: readonly T[];
}

const ref = (path: string) => ({
  $ref: `https://raw.githubusercontent.com/harshanandak/forge/main/schemas/${path}`,
});
const closed = (properties: SchemaObject, optional: string[] = []) => ({
  type: "object",
  properties,
  required: Object.keys(properties).filter((key) => !optional.includes(key)),
  additionalProperties: false,
});
const ARGUMENT = "^[A-Za-z0-9@%+=:,./_-]+$";
const INTEGRITY = "^(?:sha256:[0-9a-f]{64}|sha512-[A-Za-z0-9+/]{86}==)$";
const label = { type: "string", minLength: 1, maxLength: 128 };
const found = {
  name: label,
  description: { type: "string" },
  input: { type: "object" },
  output: { anyOf: [{ const: "unknown" }, { type: "object" }] },
  effects: ref("operation.json#/properties/effects"),
  effectsComplete: { type: "boolean" },
};
const approved = {
  ...found,
  operation: ref("common.json#/$defs/OperationName"),
  args: {
    type: "array",
    maxItems: 64,
    items: {
      anyOf: [
        { type: "string", maxLength: 128, pattern: ARGUMENT },
        closed({ input: label }),
      ],
    },
  },
  callers: ref("operation.json#/properties/callers"),
  timeoutMs: ref("operation.json#/properties/timeoutMs"),
  fingerprint: ref("common.json#/$defs/Digest"),
};
export const MAX_ENDPOINTS = 128;
const file = (version: string, endpoint: SchemaObject) => ({
  $id: `forge:${version}`,
  ...closed({
    schemaVersion: { const: version },
    kind: { enum: ["mcp", "cli"] },
    source: closed({
      name: { type: "string", maxLength: 214, pattern: PACKAGE_NAME },
      version: ref("common.json#/$defs/SemVer"),
      integrity: { type: "string", pattern: INTEGRITY },
    }),
    endpoints: {
      type: "array",
      maxItems: MAX_ENDPOINTS,
      items: closed(endpoint, ["description", "args"]),
    },
  }),
});
const registry = new SchemaRegistry([
  ...SCHEMA_DOCUMENTS,
  file("forge.adapter/1", approved),
  file("forge.adapter-inventory/1", found),
]);

const LISTS = new Set(["allOf", "anyOf", "oneOf"]);
const NOT_HASHED = new Set(["$schema", "$id", "$defs", "description"]);

function resolved(root: SchemaObject | "unknown"): unknown {
  if (root === "unknown") return root;
  const own = new SchemaRegistry([root]);
  const base = typeof root.$id === "string" ? root.$id : own.base;
  const spend = schemaBudget();
  const visit = (node: unknown, depth: number): unknown => {
    spend(depth, 1 + Math.ceil(canonicalJson(node).length / 64));
    if (!isSchemaObject(node)) return node;
    const below = (value: unknown) => visit(value, depth + 1);
    const parts = Object.entries(node)
      .filter(([key]) => !NOT_HASHED.has(key))
      .map(([key, value]): [string, unknown] => {
        if (key === "$ref")
          return [key, below(own.lookup(value as string, base))];
        if (DIRECT_SUBSCHEMAS.has(key)) return [key, below(value)];
        if (LISTS.has(key)) return [key, (value as unknown[]).map(below)];
        if (key !== "properties") return [key, value];
        const fields = Object.entries(value as SchemaObject);
        const seen = fields.map(([name, field]) => [name, below(field)]);
        return [key, Object.fromEntries(seen)];
      });
    return parts.length === 1 && parts[0]![0] === "$ref"
      ? parts[0]![1]
      : Object.fromEntries(parts);
  };
  return visit(root, 0);
}

const reviewed = (endpoint: Endpoint) => ({
  name: endpoint.name,
  operation: endpoint.operation,
  input: resolved(endpoint.input),
  output: resolved(endpoint.output),
  args: endpoint.args ?? null,
  effects: [endpoint.effectsComplete, ...endpoint.effects.toSorted()],
  callers: endpoint.callers.toSorted(),
  timeoutMs: endpoint.timeoutMs,
});
export const fingerprint = (endpoint: Endpoint): string =>
  digestValue(reviewed(endpoint));

const differs = (a: unknown, b: unknown) =>
  canonicalJson(a) !== canonicalJson(b);
const refuse = (message: string): never => {
  throw new Error(message);
};
function unique<T extends Found>(endpoints: readonly T[], key: keyof T): void {
  const values = endpoints.map((endpoint) => endpoint[key]);
  const twice = values.find((value, index) => values.indexOf(value) !== index);
  if (twice !== undefined)
    refuse(`the ${String(key)} ${String(twice)} is used twice`);
}

function parse<T extends Found>(bytes: Uint8Array, version: string): Tool<T> {
  const parsed = parseUntrustedJson(bytes);
  if (!parsed.ok) return refuse(parsed.error.message);
  parseJsonWithUniqueNames(new TextDecoder().decode(bytes));
  const [problem] = registry.validate(`forge:${version}`, parsed.value);
  if (problem) refuse(`${problem.pointer || "/"}: ${problem.message}`);
  const tool = parsed.value as Tool<T>;
  unique(tool.endpoints, "name");
  return tool;
}

export const parseInventory = (bytes: Uint8Array): Tool<Found> =>
  parse(bytes, "forge.adapter-inventory/1");

export function parseAdapter(bytes: Uint8Array): Tool<Endpoint> {
  const adapter = parse<Endpoint>(bytes, "forge.adapter/1");
  unique(adapter.endpoints, "operation");
  const secret = secretShape(canonicalJson(adapter));
  if (secret) refuse(`the file contains a ${secret}`);
  for (const endpoint of adapter.endpoints) {
    const input = reviewed(endpoint).input as SchemaObject;
    const fields = (input.properties ?? {}) as SchemaObject;
    if ((adapter.kind === "cli") !== (endpoint.args !== undefined))
      refuse(`${endpoint.name}: args are for cli endpoints, which need them`);
    for (const arg of endpoint.args ?? [])
      if (typeof arg !== "string" && !Object.hasOwn(fields, arg.input))
        refuse(`${endpoint.name}: ${arg.input} is not an input field`);
  }
  return adapter;
}

export function compare(adapter: Tool<Endpoint>, inventory: Tool<Found>) {
  const found = new Map(inventory.endpoints.map((e) => [e.name, e]));
  const moved =
    adapter.kind !== inventory.kind ||
    differs(adapter.source, inventory.source);
  const report = {
    unchanged: [] as string[],
    added: [] as string[],
    changed: [] as { name: string; parts: string[]; fingerprint: string }[],
    removed: [] as string[],
    quarantined: [] as { name: string; reasons: string[] }[],
    descriptionsChanged: [] as string[],
    usable: [] as Endpoint[],
  };
  for (const endpoint of adapter.endpoints) {
    const { name } = endpoint;
    const now = found.get(name);
    if (now === undefined) {
      report.removed.push(name);
      continue;
    }
    found.delete(name);
    const reasons: string[] = [];
    if (moved) reasons.push("the tool's version or integrity changed");
    if (!now.effectsComplete)
      reasons.push("its effects are unknown or incomplete");
    try {
      const before = reviewed(endpoint);
      const after = reviewed({ ...endpoint, ...now });
      const parts: string[] = (["input", "output", "effects"] as const).filter(
        (part) => differs(before[part], after[part]),
      );
      if (
        endpoint.description !== now.description ||
        (["input", "output"] as const).some(
          (part) => !parts.includes(part) && differs(endpoint[part], now[part]),
        )
      )
        report.descriptionsChanged.push(name);
      if (digestValue(before) !== endpoint.fingerprint) parts.push("approval");
      if (parts.length === 0) report.unchanged.push(name);
      else {
        report.changed.push({ name, parts, fingerprint: digestValue(after) });
        reasons.push(`changed since approval: ${parts.join(", ")}`);
      }
    } catch (error) {
      reasons.push(`its schema is not usable: ${(error as Error).message}`);
    }
    if (reasons.length === 0) report.usable.push(endpoint);
    else report.quarantined.push({ name, reasons });
  }
  for (const name of found.keys()) {
    report.added.push(name);
    report.quarantined.push({ name, reasons: ["it is new and not approved"] });
  }
  return report;
}
