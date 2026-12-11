import { redactReport } from "../../src/blocks/report/redact.ts";
import type { McpTool } from "./mcp-read.ts";

const FIXED_TASK = "Using the hosted MCP server";
const DESCRIPTION_LIMIT = 300;
const OPERATION_LIMIT = 1_000;
const ERROR_LIMIT = 4_000;
const SUGGESTION_LIMIT = 2_000;
const BUCKET_CAP = 20;
const BUCKET_WINDOW_MS = 3_600_000;
const BUCKET_SWEEP_AT = 1_024;
const MIN_LABEL_LENGTH = 3;
const CLERK_FEEDBACK_URL = "https://api.clerk.com/v1/feedback";

const KINDS: readonly string[] = ["missing", "broken", "confusing", "idea"];
const IMPACTS: readonly string[] = ["blocked", "worked_around", "friction"];

export type SubmitFeedbackOutcome =
  | { readonly feedback_id: string }
  | { readonly status: "rate_limited" | "rejected" | "unconfirmed" };

export const FEEDBACK_TOOL: McpTool = {
  op: "feedback.submit",
  name: "submit_feedback",
  description:
    "File feedback about the hosted MCP server. The server strips paths, project names and secrets before sending.",
  inputSchema: {
    type: "object",
    properties: {
      kind: { type: "string", enum: [...KINDS] },
      task: { type: "string" },
      description: { type: "string" },
      impact: { type: "string", enum: [...IMPACTS] },
      operation: { type: "string" },
      error: { type: "string" },
      suggestion: { type: "string" },
    },
    required: ["kind", "task", "description"],
    additionalProperties: false,
  },
  readOnly: false,
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const clip = (value: string, limit: number): string =>
  Array.from(value).slice(0, limit).join("");

const redactField = (
  value: string,
  labels: readonly string[],
  limit: number,
): string => clip(redactReport(value, labels), limit);

interface BucketEntry {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, BucketEntry>();

function takeBucket(subject: string, project: string, now: number): boolean {
  const key = JSON.stringify([subject, project]);
  const existing = buckets.get(key);
  if (existing !== undefined && now < existing.resetAt) {
    if (existing.count >= BUCKET_CAP) return false;
    existing.count += 1;
    return true;
  }
  if (buckets.size >= BUCKET_SWEEP_AT) {
    for (const [entryKey, entry] of buckets)
      if (now >= entry.resetAt) buckets.delete(entryKey);
  }
  buckets.set(key, { count: 1, resetAt: now + BUCKET_WINDOW_MS });
  return true;
}

function parseFeedback(
  input: unknown,
  labels: readonly string[],
):
  | {
      readonly kind: string;
      readonly description: string;
      readonly impact?: string;
      readonly operation?: string;
      readonly error?: string;
      readonly suggestion?: string;
    }
  | undefined {
  if (!isObject(input)) return undefined;
  const kind = input.kind;
  if (typeof kind !== "string" || !KINDS.includes(kind)) return undefined;
  const description = input.description;
  if (typeof description !== "string" || description.trim() === "")
    return undefined;
  let impact: string | undefined;
  if (input.impact !== undefined) {
    if (typeof input.impact !== "string" || !IMPACTS.includes(input.impact))
      return undefined;
    impact = input.impact;
  }
  const optional = (
    name: "operation" | "error" | "suggestion",
    limit: number,
  ): string | undefined | null => {
    const value = input[name];
    if (value === undefined) return undefined;
    if (typeof value !== "string") return null;
    if (value.trim() === "") return undefined;
    return redactField(value, labels, limit);
  };
  const operation = optional("operation", OPERATION_LIMIT);
  const error = optional("error", ERROR_LIMIT);
  const suggestion = optional("suggestion", SUGGESTION_LIMIT);
  if (operation === null || error === null || suggestion === null)
    return undefined;
  return {
    kind,
    description: redactField(description, labels, DESCRIPTION_LIMIT),
    ...(impact === undefined ? {} : { impact }),
    ...(operation === undefined ? {} : { operation }),
    ...(error === undefined ? {} : { error }),
    ...(suggestion === undefined ? {} : { suggestion }),
  };
}

export interface SubmitFeedbackRequest {
  readonly secretKey: string;
  readonly subject: string;
  readonly project: string;
  readonly labels: readonly string[];
  readonly now?: number;
  readonly fetchFn?: typeof fetch;
}

export async function submitFeedback(
  input: unknown,
  request: SubmitFeedbackRequest,
): Promise<SubmitFeedbackOutcome> {
  const labels = request.labels.filter(
    (label) => label.trim().length >= MIN_LABEL_LENGTH,
  );
  const parsed = parseFeedback(input, labels);
  if (parsed === undefined) return { status: "rejected" };
  const now = request.now ?? Date.now();
  if (!takeBucket(request.subject, request.project, now))
    return { status: "rate_limited" };
  const payload = { ...parsed, task: FIXED_TASK };
  const doFetch = request.fetchFn ?? fetch;
  let response: Response;
  try {
    response = await doFetch(CLERK_FEEDBACK_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${request.secretKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return { status: "unconfirmed" };
  }
  if (response.status === 429) {
    void response.body?.cancel().catch(() => undefined);
    return { status: "rate_limited" };
  }
  if (response.status >= 400 && response.status < 500) {
    void response.body?.cancel().catch(() => undefined);
    return { status: "rejected" };
  }
  if (response.status < 200 || response.status >= 300) {
    void response.body?.cancel().catch(() => undefined);
    return { status: "unconfirmed" };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { status: "unconfirmed" };
  }
  const id = isObject(body) ? body.id : undefined;
  return typeof id === "string" && id !== ""
    ? { feedback_id: id }
    : { status: "unconfirmed" };
}

export function feedbackResponse(outcome: SubmitFeedbackOutcome): Response {
  if ("feedback_id" in outcome)
    return Response.json({ ok: true, result: outcome });
  return Response.json({
    ok: false,
    error: { code: outcome.status, message: outcome.status },
    result: outcome,
  });
}
