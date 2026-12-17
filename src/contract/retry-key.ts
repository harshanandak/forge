import type { SchemaObject } from "./schema.ts";

export const INTENT_ID_PATTERN: RegExp = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export const INTENT_ID_PROPERTY: SchemaObject = {
  type: "string",
  maxLength: 128,
  pattern: INTENT_ID_PATTERN.source,
  description:
    "Optional retry key. Repeating this write with the same intent_id and the same arguments returns the original result without repeating the effect; the same intent_id with different arguments is refused.",
};

export const INTENT_INVALID_MESSAGE =
  "intent_id must be 1-128 characters: letters, digits, '.', '_', ':' or '-', starting with a letter or digit";
export const INTENT_CONFLICT_MESSAGE =
  "intent_id was already used with different arguments; reuse the original arguments to replay it, or send a new intent_id";
export const INTENT_EXPIRED_MESSAGE =
  "intent_id was first used more than 24 hours ago, so its result can no longer be replayed and nothing was written; check whether the earlier write happened, then send a new intent_id if it is still needed";

export const RECEIPT_CONFLICT_MESSAGE =
  "Request ID belongs to a different input";
export const REMAINS_REFUSED_MESSAGE =
  "Request ID remains refused; use a fresh request ID";
export const REPLAY_ENDED_MESSAGE =
  "Request replay window ended; use a fresh request ID";

export const REPLAY_WINDOW_MS: number = 24 * 60 * 60 * 1000;

const INTENT_MESSAGES: ReadonlyMap<unknown, string> = new Map([
  [RECEIPT_CONFLICT_MESSAGE, INTENT_CONFLICT_MESSAGE],
  [REPLAY_ENDED_MESSAGE, INTENT_EXPIRED_MESSAGE],
  [REMAINS_REFUSED_MESSAGE, INTENT_EXPIRED_MESSAGE],
]);

export const intentMessage = (message: unknown): string | undefined =>
  INTENT_MESSAGES.get(message);

const INTENT_REQUEST = /^intent-[0-9a-f]{64}$/;

export const intentRequestId = (digest: string): string => `intent-${digest}`;

export const isIntentRequest = (requestId: string): boolean =>
  INTENT_REQUEST.test(requestId);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function withIntentField(schema: SchemaObject): SchemaObject {
  const defs = isRecord(schema.$defs) ? schema.$defs : undefined;
  const seen = new Set<string>();
  const layers: Record<string, unknown>[] = [];
  let current: Record<string, unknown> = schema;
  while (true) {
    const { $ref, ...rest } = current;
    layers.push(rest);
    if (typeof $ref !== "string") break;
    const name = /^#\/\$defs\/(.+)$/.exec($ref)?.[1];
    if (name === undefined || seen.has(name) || !defs || !isRecord(defs[name]))
      break;
    seen.add(name);
    current = defs[name];
  }
  let composed: Record<string, unknown> = {};
  let properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const layer of layers.reverse()) {
    if (Array.isArray(layer.required))
      for (const name of layer.required)
        if (typeof name === "string" && !required.includes(name))
          required.push(name);
    if (isRecord(layer.properties))
      for (const [key, value] of Object.entries(layer.properties)) {
        const below = properties[key];
        properties = {
          ...properties,
          [key]:
            isRecord(below) && isRecord(value) ? { ...below, ...value } : value,
        };
      }
    composed = { ...composed, ...layer };
  }
  return {
    ...composed,
    ...(required.length > 0 ? { required } : {}),
    properties: {
      ...properties,
      intent_id: INTENT_ID_PROPERTY,
    },
  };
}
