import { quoteDisplayText as quote } from "../contract/display-text.ts";
import { withIntentField } from "../contract/retry-key.ts";
import { pointerFragment, schemaBudget } from "../contract/schema.ts";
import type { SurfaceCatalog } from "./catalog.ts";
import { record, success, visible, type CallOptions } from "./dispatch.ts";
import { failure, type SurfaceResponse } from "./result.ts";

type Node = Readonly<Record<string, unknown>>;

function literal(value: unknown): string {
  if (typeof value === "string") return quote(value);
  if (value === null || typeof value === "boolean" || Number.isFinite(value))
    return String(value);
  return "unknown";
}

function union(types: string[]): string {
  return !types.length || types.includes("unknown")
    ? "unknown"
    : [...new Set(types)].join(" | ");
}

function schemaType(root: unknown): string {
  const spend = schemaBudget();
  const active = new Set<Node>();

  function reference(ref: unknown, depth: number): string {
    if (typeof ref !== "string" || !ref.startsWith("#")) return "unknown";
    let path;
    try {
      path = pointerFragment(ref.slice(1));
    } catch (error) {
      if (error instanceof URIError) return "unknown";
      throw error;
    }
    if (!path) return "unknown";
    spend(depth, path.length);
    let target = root;
    for (const key of path) {
      if (!target || typeof target !== "object" || !Object.hasOwn(target, key))
        return "unknown";
      target = (target as Node)[key];
    }
    return visit(target, depth + 1);
  }

  function objectType(node: Node, depth: number): string {
    const properties = record(node.properties) ?? {};
    const keys = Object.keys(properties);
    const required = Array.isArray(node.required) ? node.required : [];
    spend(depth, keys.length + required.length);
    const mandatory = new Set(
      required.filter((key): key is string => typeof key === "string"),
    );
    const names = [...new Set([...keys, ...mandatory])].sort();
    const extra = node.additionalProperties;
    if (!names.length) {
      return `Record<string, ${extra === false ? "never" : visit(extra, depth + 1)}>`;
    }
    const members = names.map((key) => {
      const type = Object.hasOwn(properties, key)
        ? visit(properties[key], depth + 1)
        : "unknown";
      return `${quote(key)}${mandatory.has(key) ? "" : "?"}: ${type};`;
    });
    if (extra !== false) members.push("[key: string]: unknown;");
    return `{ ${members.join(" ")} }`;
  }

  function typed(node: Node, type: unknown, depth: number): string {
    switch (type) {
      case "string":
      case "null":
      case "boolean":
      case "number":
        return type;
      case "integer":
        return "number";
      case "array":
        return Array.isArray(node.items)
          ? "unknown"
          : `Array<${visit(node.items, depth + 1)}>`;
      case "object":
        return objectType(node, depth);
      default:
        return "unknown";
    }
  }

  function render(node: Node, depth: number): string {
    if ("$dynamicRef" in node) return "unknown";
    if (node.type === "object" && node.patternProperties)
      return objectType({ ...node, additionalProperties: true }, depth);
    if (node.type === "array" && Array.isArray(node.prefixItems)) {
      spend(depth, node.prefixItems.length);
      const elements = [...(node.prefixItems as unknown[]), node.items].map(
        (item) => visit(item, depth + 1),
      );
      return "Array<" + union(elements) + ">";
    }
    if (Array.isArray(node.allOf)) {
      const { allOf, ...base } = node;
      spend(depth, allOf.length);
      const parts = [
        render(base, depth),
        ...allOf.map((branch) => visit(branch, depth + 1)),
      ].filter((type) => type !== "unknown");
      return parts.length
        ? parts.map((type) => `(${type})`).join(" & ")
        : "unknown";
    }
    if ("$ref" in node) return reference(node.$ref, depth);
    if ("const" in node) return literal(node.const);
    if (Array.isArray(node.enum)) {
      spend(depth, node.enum.length);
      return union(node.enum.map(literal));
    }
    const branches = node.anyOf ?? node.oneOf;
    if (Array.isArray(branches)) {
      spend(depth, branches.length);
      const alternatives = union(
        branches.map((branch) => visit(branch, depth + 1)),
      );
      if (node.type === undefined) return alternatives;
      const { anyOf: _anyOf, oneOf: _oneOf, ...base } = node;
      const common = render(base, depth);
      if (alternatives === "unknown") return common;
      return common === "unknown"
        ? alternatives
        : "(" + common + ") & (" + alternatives + ")";
    }
    if (Array.isArray(node.type)) {
      spend(depth, node.type.length);
      return union(node.type.map((type) => typed(node, type, depth)));
    }
    return typed(node, node.type, depth);
  }

  function visit(value: unknown, depth: number): string {
    spend(depth);
    if (value === false) return "never";
    const node = record(value);
    if (!node || active.has(node)) return "unknown";
    active.add(node);
    const result = render(node, depth);
    active.delete(node);
    return result;
  }

  try {
    return visit(root, 0);
  } catch {
    return "unknown";
  }
}

export function catalogDeclarations(
  catalog: SurfaceCatalog,
  options: CallOptions,
  valid: boolean,
): SurfaceResponse {
  try {
    if (!valid)
      throw new Error("Use forge catalog --dts without other arguments.");
    const entries = new Map<
      string,
      ReturnType<SurfaceCatalog["list"]>[number]
    >();
    for (const entry of visible(catalog, options.caller, options.readOnly)) {
      if (entries.has(entry.op))
        throw new Error(`Duplicate operation ${quote(entry.op)}.`);
      entries.set(entry.op, entry);
    }
    const lines = ["export type ForgeCatalog = {"];
    for (const name of [...entries.keys()].sort()) {
      const entry = entries.get(name)!;
      const input = entry.projectSchema
        ? entry.projectSchema("input")
        : entry.declaration.retryKey && entry.inputSchema
          ? withIntentField(entry.inputSchema)
          : entry.inputSchema;
      const output = entry.projectSchema
        ? entry.projectSchema("output")
        : entry.outputSchema;
      lines.push(
        `  ${quote(name)}: { readonly input: ${schemaType(input)}; readonly output: ${schemaType(output)}; };`,
      );
    }
    const stdout = [...lines, "}", ""].join("\n");
    return { envelope: success("catalog.list", stdout), stdout, exitCode: 0 };
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Cannot generate catalog declarations.";
    return {
      envelope: failure("INPUT_INVALID", message),
      stdout: "",
      stderr: message + "\n",
      exitCode: 1,
    };
  }
}
