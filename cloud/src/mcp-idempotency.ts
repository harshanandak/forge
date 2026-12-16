import {
  REMAINS_REFUSED_MESSAGE,
  REPLAY_ENDED_MESSAGE,
} from "./issue-receipts.ts";
import type { McpTool } from "./mcp-read.ts";

export const INTENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const NOT_IDEMPOTENT_OPS: ReadonlySet<string> = new Set([
  "cloud.block-invoke",
  "feedback.submit",
]);

const INTENT_ID_PROPERTY = {
  type: "string",
  maxLength: 128,
  pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$",
  description:
    "Optional retry key. Repeating this write with the same intent_id and the same arguments returns the original result without repeating the effect; the same intent_id with different arguments is refused.",
} as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const acceptsIntentId = (tool: McpTool): boolean =>
  !tool.annotations.readOnlyHint && !NOT_IDEMPOTENT_OPS.has(tool.op);

export function withIntentId(tool: McpTool): McpTool {
  if (!acceptsIntentId(tool)) return tool;
  const properties = tool.inputSchema.properties;
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...(isRecord(properties) ? properties : {}),
        intent_id: INTENT_ID_PROPERTY,
      },
    },
  };
}

export type IntentResolution =
  | { readonly kind: "none"; readonly input: Record<string, unknown> }
  | {
      readonly kind: "keyed";
      readonly input: Record<string, unknown>;
      readonly requestId: string;
    }
  | { readonly kind: "invalid"; readonly message: string };

async function requestIdFor(
  project: string,
  op: string,
  intentId: string,
): Promise<string> {
  const bytes = new TextEncoder().encode(
    JSON.stringify(["forge-mcp-intent", 1, project, op, intentId]),
  );
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hex = Array.from(digest, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `mcp-intent-${hex}`;
}

export async function resolveIntent(
  project: string,
  op: string,
  input: Record<string, unknown>,
): Promise<IntentResolution> {
  if (!("intent_id" in input) || NOT_IDEMPOTENT_OPS.has(op))
    return { kind: "none", input };
  const { intent_id: intentId, ...rest } = input;
  if (typeof intentId !== "string" || !INTENT_ID_PATTERN.test(intentId))
    return {
      kind: "invalid",
      message:
        "intent_id must be 1-128 characters: letters, digits, '.', '_', ':' or '-', starting with a letter or digit",
    };
  return {
    kind: "keyed",
    input: rest,
    requestId: await requestIdFor(project, op, intentId),
  };
}

const RECEIPT_CONFLICT_MESSAGE = "Request ID belongs to a different input";

export const INTENT_CONFLICT_MESSAGE =
  "intent_id was already used with different arguments; reuse the original arguments to replay it, or send a new intent_id";

export const INTENT_EXPIRED_MESSAGE =
  "intent_id was first used more than 24 hours ago, so its result can no longer be replayed and nothing was written; check whether the earlier write happened, then send a new intent_id if it is still needed";

const INTENT_MESSAGES: ReadonlyMap<unknown, string> = new Map([
  [RECEIPT_CONFLICT_MESSAGE, INTENT_CONFLICT_MESSAGE],
  [REPLAY_ENDED_MESSAGE, INTENT_EXPIRED_MESSAGE],
  [REMAINS_REFUSED_MESSAGE, INTENT_EXPIRED_MESSAGE],
]);

export async function explainIntentConflict(
  response: Response,
): Promise<Response> {
  if (response.ok) return response;
  const body = (await response
    .clone()
    .json()
    .catch(() => undefined)) as
    { ok?: unknown; error?: { code?: unknown; message?: unknown } } | undefined;
  const message = INTENT_MESSAGES.get(body?.error?.message);
  if (
    body?.ok !== false ||
    body.error?.code !== "INPUT_CONFLICT" ||
    message === undefined
  )
    return response;
  return Response.json(
    {
      ...body,
      error: { ...body.error, message },
    },
    { status: response.status },
  );
}
