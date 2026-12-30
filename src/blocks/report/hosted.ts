import { redactReport } from "./redact.ts";
const FIXED_TASK = "Using the hosted MCP server";
const DESCRIPTION_LIMIT = 300;
const OPERATION_LIMIT = 1_000;
const ERROR_LIMIT = 4_000;
const SUGGESTION_LIMIT = 2_000;
const PRECLIP_FACTOR = 4;
const MIN_LABEL_LENGTH = 3;
const MASK = "[redacted]";
const CLERK_FEEDBACK_URL = "https://api.clerk.com/v1/feedback";
const WORKERS_NO_FOLLOW = "manual";
const CLERK_SOURCE = { type: "mcp" } as const;
const CLERK_REPORTER = { type: "agent" } as const;

const KINDS: readonly string[] = ["missing", "broken", "confusing", "idea"];
const IMPACTS: readonly string[] = ["blocked", "worked_around", "friction"];

const TOKEN_SHAPES: readonly RegExp[] = [
  /\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9_-]+/g,
  /\b(?:user|org)_[A-Za-z0-9]{3,}\b/g,
  /\b[0-9a-fA-F]{40,}\b/g,
  /[A-Za-z0-9+/=_-]{24,}/g,
];

export type SubmitFeedbackOutcome =
  | { readonly feedback_id: string }
  | {
      readonly status: "rate_limited" | "rejected" | "unconfirmed";
      readonly reason:
        | "invalid_input"
        | "local_rate_limit"
        | "rate_limit_store_unavailable"
        | "upstream_rate_limit"
        | "upstream_auth"
        | "upstream_status"
        | "upstream_timeout"
        | "upstream_unreachable"
        | "upstream_unreadable";
      readonly invalidField?: string;
      readonly upstreamStatus?: number;
    };

export const FEEDBACK_TOOL: {
  readonly op: string;
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations: {
    readonly readOnlyHint: false;
    readonly destructiveHint: false;
    readonly idempotentHint: false;
  };
} = {
  op: "feedback.submit",
  name: "submit_feedback",
  description:
    "File feedback about the hosted MCP server. The server strips paths, project names and secrets before sending.",
  inputSchema: {
    type: "object",
    properties: {
      kind: {
        type: "string",
        enum: [...KINDS],
        description: "What kind of feedback this is.",
      },
      task: {
        type: "string",
        description:
          "What you were trying to do. The server replaces it with a fixed hosted-MCP task before sending.",
      },
      description: {
        type: "string",
        description:
          "What happened or what you need, capped at 300 characters after server redaction.",
      },
      impact: {
        type: "string",
        enum: [...IMPACTS],
        description: "How much this feedback affected your work.",
      },
      operation: {
        type: "string",
        description: "The MCP tool or operation involved, when there is one.",
      },
      error: {
        type: "string",
        description: "The error text or behavior you observed.",
      },
      suggestion: {
        type: "string",
        description: "The change you suggest.",
      },
    },
    required: ["kind", "task", "description"],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
  },
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isDeadline = (caught: unknown): boolean =>
  isObject(caught) &&
  (caught.name === "TimeoutError" || caught.name === "AbortError");

const clip = (value: string, limit: number): string =>
  Array.from(value).slice(0, limit).join("");

function maskTokenShapes(text: string): string {
  let result = text;
  for (const pattern of TOKEN_SHAPES) result = result.replaceAll(pattern, MASK);
  return result;
}

function labelVariantPattern(label: string): RegExp | undefined {
  const chars = Array.from(label.trim()).filter(
    (char) => char !== "-" && char !== "_" && char !== ".",
  );
  if (chars.length === 0) return undefined;
  const body = chars
    .map((char) => char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[-_.]?");
  return new RegExp(body, "gi");
}

function maskLabelVariants(text: string, labels: readonly string[]): string {
  let result = text;
  for (const label of labels) {
    const pattern = labelVariantPattern(label);
    if (pattern !== undefined) result = result.replaceAll(pattern, MASK);
  }
  return result;
}

const redactField = (
  value: string,
  labels: readonly string[],
  limit: number,
): string =>
  clip(
    maskTokenShapes(
      maskLabelVariants(
        redactReport(clip(value, limit * PRECLIP_FACTOR), labels),
        labels,
      ),
    ),
    limit,
  );

interface ParsedFeedback {
  readonly kind: string;
  readonly description: string;
  readonly impact?: string;
  readonly operation?: string;
  readonly error?: string;
  readonly suggestion?: string;
}

function redactParsed(
  parsed: ParsedFeedback,
  labels: readonly string[],
): ParsedFeedback {
  return {
    kind: parsed.kind,
    description: redactField(parsed.description, labels, DESCRIPTION_LIMIT),
    ...(parsed.impact === undefined ? {} : { impact: parsed.impact }),
    ...(parsed.operation === undefined
      ? {}
      : {
          operation: redactField(parsed.operation, labels, OPERATION_LIMIT),
        }),
    ...(parsed.error === undefined
      ? {}
      : { error: redactField(parsed.error, labels, ERROR_LIMIT) }),
    ...(parsed.suggestion === undefined
      ? {}
      : {
          suggestion: redactField(parsed.suggestion, labels, SUGGESTION_LIMIT),
        }),
  };
}

type FeedbackValidation =
  | { readonly ok: true; readonly value: ParsedFeedback }
  | { readonly ok: false; readonly field: string };

function validateFeedback(input: unknown): FeedbackValidation {
  if (!isObject(input)) return { ok: false, field: "input" };
  const kind = input.kind;
  if (typeof kind !== "string" || !KINDS.includes(kind))
    return { ok: false, field: "kind" };
  const description = input.description;
  if (typeof description !== "string" || description.trim() === "")
    return { ok: false, field: "description" };
  let impact: string | undefined;
  if (input.impact !== undefined) {
    if (typeof input.impact !== "string" || !IMPACTS.includes(input.impact))
      return { ok: false, field: "impact" };
    impact = input.impact;
  }
  const optional = (
    name: "operation" | "error" | "suggestion",
  ): string | undefined | null => {
    const value = input[name];
    if (value === undefined) return undefined;
    if (typeof value !== "string") return null;
    if (value.trim() === "") return undefined;
    return value;
  };
  const operation = optional("operation");
  const error = optional("error");
  const suggestion = optional("suggestion");
  if (operation === null) return { ok: false, field: "operation" };
  if (error === null) return { ok: false, field: "error" };
  if (suggestion === null) return { ok: false, field: "suggestion" };
  return {
    ok: true,
    value: {
      kind,
      description,
      ...(impact === undefined ? {} : { impact }),
      ...(operation === undefined ? {} : { operation }),
      ...(error === undefined ? {} : { error }),
      ...(suggestion === undefined ? {} : { suggestion }),
    },
  };
}

export interface SubmitFeedbackRequest {
  readonly secretKey: string;
  readonly labels: readonly string[];
  readonly takeBucket: (now: number) => Promise<boolean>;
  readonly now?: number;
  readonly fetchFn: typeof fetch;
}

export async function submitFeedback(
  input: unknown,
  request: SubmitFeedbackRequest,
): Promise<SubmitFeedbackOutcome> {
  const validation = validateFeedback(input);
  if (!validation.ok)
    return {
      status: "rejected",
      reason: "invalid_input",
      invalidField: validation.field,
    };
  const now = request.now ?? Date.now();
  let allowed: boolean;
  try {
    allowed = await request.takeBucket(now);
  } catch {
    return { status: "unconfirmed", reason: "rate_limit_store_unavailable" };
  }
  if (!allowed) return { status: "rate_limited", reason: "local_rate_limit" };
  const labels = request.labels.filter(
    (label) => label.trim().length >= MIN_LABEL_LENGTH,
  );
  const parsed = redactParsed(validation.value, labels);
  const payload = {
    ...parsed,
    task: FIXED_TASK,
    source: CLERK_SOURCE,
    reporter: CLERK_REPORTER,
  };
  const doFetch = request.fetchFn;
  let response: Response;
  try {
    response = await doFetch(CLERK_FEEDBACK_URL, {
      method: "POST",
      redirect: WORKERS_NO_FOLLOW,
      headers: {
        authorization: `Bearer ${request.secretKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (caught) {
    return {
      status: "unconfirmed",
      reason: isDeadline(caught) ? "upstream_timeout" : "upstream_unreachable",
    };
  }
  if (response.status === 429) {
    void response.body?.cancel().catch(() => undefined);
    return {
      status: "rate_limited",
      reason: "upstream_rate_limit",
      upstreamStatus: response.status,
    };
  }
  if (response.status === 401 || response.status === 403) {
    void response.body?.cancel().catch(() => undefined);
    return {
      status: "unconfirmed",
      reason: "upstream_auth",
      upstreamStatus: response.status,
    };
  }
  if (response.status >= 400 && response.status < 500) {
    void response.body?.cancel().catch(() => undefined);
    return {
      status: "rejected",
      reason: "upstream_status",
      upstreamStatus: response.status,
    };
  }
  if (response.status < 200 || response.status >= 300) {
    void response.body?.cancel().catch(() => undefined);
    return {
      status: "unconfirmed",
      reason: "upstream_status",
      upstreamStatus: response.status,
    };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch (caught) {
    return {
      status: "unconfirmed",
      reason: isDeadline(caught) ? "upstream_timeout" : "upstream_unreadable",
    };
  }
  const id = isObject(body) ? body.id : undefined;
  return typeof id === "string" && id !== ""
    ? { feedback_id: id }
    : { status: "unconfirmed", reason: "upstream_unreadable" };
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
