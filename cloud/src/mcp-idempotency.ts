import { hosted } from "./hosted-registration.ts";
import {
  INTENT_ID_PATTERN,
  INTENT_ID_PROPERTY,
  INTENT_INVALID_MESSAGE,
  intentMessage,
} from "../../src/contract/retry-key.ts";
import type { McpTool } from "./mcp-project.ts";

const NOT_IDEMPOTENT_OPS: ReadonlySet<string> = new Set([
  "cloud.block-invoke",
  ...hosted.tools.map((tool) => tool.op),
]);

export const SNAPSHOT_REV_PATTERN: RegExp = /^sha256:[0-9a-f]{64}$/;
export const SNAPSHOT_REV_INVALID_MESSAGE =
  "snapshot_rev must be sha256:<64 lowercase hex characters>";

const { description: _intentDescription, ...HOSTED_INTENT_ID_PROPERTY } =
  INTENT_ID_PROPERTY;

const SNAPSHOT_REV_PROPERTY = { type: "string" } as const;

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
        intent_id: HOSTED_INTENT_ID_PROPERTY,
        snapshot_rev: SNAPSHOT_REV_PROPERTY,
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
      message: INTENT_INVALID_MESSAGE,
    };
  return {
    kind: "keyed",
    input: rest,
    requestId: await requestIdFor(project, op, intentId),
  };
}

export type SnapshotRevResolution =
  | { readonly kind: "none"; readonly input: Record<string, unknown> }
  | {
      readonly kind: "valid";
      readonly input: Record<string, unknown>;
      readonly snapshotRev: string;
    }
  | { readonly kind: "invalid"; readonly message: string };

export function resolveSnapshotRev(
  op: string,
  input: Record<string, unknown>,
): SnapshotRevResolution {
  if (!("snapshot_rev" in input) || NOT_IDEMPOTENT_OPS.has(op))
    return { kind: "none", input };
  const { snapshot_rev: snapshotRev, ...rest } = input;
  if (
    typeof snapshotRev !== "string" ||
    !SNAPSHOT_REV_PATTERN.test(snapshotRev)
  )
    return {
      kind: "invalid",
      message: SNAPSHOT_REV_INVALID_MESSAGE,
    };
  return {
    kind: "valid",
    input: rest,
    snapshotRev,
  };
}

export async function explainIntentConflict(
  response: Response,
): Promise<Response> {
  if (response.ok) return response;
  const body = (await response
    .clone()
    .json()
    .catch(() => undefined)) as
    { ok?: unknown; error?: { code?: unknown; message?: unknown } } | undefined;
  const message = intentMessage(body?.error?.message);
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
