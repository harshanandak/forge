import type { SchemaObject } from "./schema.ts";

export interface ConfigProblem {
  readonly code: string;
  readonly path: string;
  readonly at: string;
  readonly message: string;
}

export function list(items: SchemaObject, minItems = 0): SchemaObject {
  return { type: "array", items, minItems, uniqueItems: true };
}

export function closed(
  properties: SchemaObject,
  required: readonly string[] = [],
): SchemaObject {
  return { type: "object", additionalProperties: false, required, properties };
}
