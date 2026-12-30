import { expect, setDefaultTimeout, test } from "bun:test";
import {
  FEEDBACK_TOOL,
  submitFeedback,
  type SubmitFeedbackRequest,
} from "../../cloud/src/hosted-registration.ts";

setDefaultTimeout(30_000);

const valid = {
  kind: "idea",
  task: "anything",
  description: "A small suggestion",
};

const fetchReply = (run: () => Promise<Response>) =>
  ((..._args: Parameters<typeof fetch>) => run()) as typeof fetch;

async function submit(
  input: unknown = valid,
  override: Partial<SubmitFeedbackRequest> = {},
) {
  const calls: string[] = [];
  const given =
    override.fetchFn ??
    fetchReply(() => Promise.resolve(Response.json({ id: "fbk_unit" })));
  const fetchFn = ((...args: Parameters<typeof fetch>) => {
    calls.push("fetch");
    return given(...args);
  }) as typeof fetch;
  const outcome = await submitFeedback(input, {
    secretKey: "fixture-secret",
    labels: [],
    takeBucket: () => Promise.resolve(true),
    ...override,
    fetchFn,
  });
  return { outcome, calls };
}

test("local validation failures name the invalid field and make no upstream call", async () => {
  const cases = [
    [null, "input"],
    [{ ...valid, kind: "bogus" }, "kind"],
    [{ ...valid, description: "" }, "description"],
    [{ ...valid, impact: "bogus" }, "impact"],
    [{ ...valid, operation: 1 }, "operation"],
    [{ ...valid, error: 1 }, "error"],
    [{ ...valid, suggestion: 1 }, "suggestion"],
  ] as const;
  for (const [input, invalidField] of cases) {
    const result = await submit(input);
    expect(result.outcome).toEqual({
      status: "rejected",
      reason: "invalid_input",
      invalidField,
    });
    expect(result.calls).toEqual([]);
  }
});

test("bucket failure and denial are distinct before any upstream call", async () => {
  const unavailable = await submit(valid, {
    takeBucket: () => Promise.reject(new Error("store down")),
  });
  expect(unavailable.outcome).toEqual({
    status: "unconfirmed",
    reason: "rate_limit_store_unavailable",
  });
  expect(unavailable.calls).toEqual([]);
  const limited = await submit(valid, {
    takeBucket: () => Promise.resolve(false),
  });
  expect(limited.outcome).toEqual({
    status: "rate_limited",
    reason: "local_rate_limit",
  });
  expect(limited.calls).toEqual([]);
});

test("upstream HTTP outcomes carry their stage and numeric status", async () => {
  const cases = [
    [
      401,
      { status: "unconfirmed", reason: "upstream_auth", upstreamStatus: 401 },
    ],
    [
      403,
      { status: "unconfirmed", reason: "upstream_auth", upstreamStatus: 403 },
    ],
    [
      422,
      { status: "rejected", reason: "upstream_status", upstreamStatus: 422 },
    ],
    [
      503,
      { status: "unconfirmed", reason: "upstream_status", upstreamStatus: 503 },
    ],
    [
      307,
      { status: "unconfirmed", reason: "upstream_status", upstreamStatus: 307 },
    ],
    [
      429,
      {
        status: "rate_limited",
        reason: "upstream_rate_limit",
        upstreamStatus: 429,
      },
    ],
  ] as const;
  for (const [status, expected] of cases) {
    const result = await submit(valid, {
      fetchFn: fetchReply(() =>
        Promise.resolve(Response.json({ error: "no" }, { status })),
      ),
    });
    expect(result.outcome).toEqual(expected);
    expect(result.calls).toEqual(["fetch"]);
  }
});

test("the Clerk request uses a redirect mode Cloudflare Workers accepts and never follows", async () => {
  const modes: unknown[] = [];
  const result = await submit(valid, {
    fetchFn: ((_input: unknown, init?: RequestInit) => {
      modes.push(init?.redirect);
      return Promise.resolve(Response.json({ id: "fbk_unit" }));
    }) as typeof fetch,
  });
  expect(result.outcome).toEqual({ feedback_id: "fbk_unit" });
  expect(modes).toEqual(["manual"]);
});

test("timeout, network failure and unreadable success bodies are distinct", async () => {
  const timeout = await submit(valid, {
    fetchFn: fetchReply(() =>
      Promise.reject(new DOMException("timed out", "TimeoutError")),
    ),
  });
  expect(timeout.outcome).toEqual({
    status: "unconfirmed",
    reason: "upstream_timeout",
  });
  const unreachable = await submit(valid, {
    fetchFn: fetchReply(() => Promise.reject(new TypeError("connect failed"))),
  });
  expect(unreachable.outcome).toEqual({
    status: "unconfirmed",
    reason: "upstream_unreachable",
  });
  const invalidJson = await submit(valid, {
    fetchFn: fetchReply(() =>
      Promise.resolve(new Response("not json", { status: 200 })),
    ),
  });
  expect(invalidJson.outcome).toEqual({
    status: "unconfirmed",
    reason: "upstream_unreadable",
  });
  const bodyDeadline = await submit(valid, {
    fetchFn: fetchReply(() =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new DOMException("timed out", "TimeoutError"));
            },
          }),
          { status: 200 },
        ),
      ),
    ),
  });
  expect(bodyDeadline.outcome).toEqual({
    status: "unconfirmed",
    reason: "upstream_timeout",
  });
  const missingId = await submit(valid, {
    fetchFn: fetchReply(() => Promise.resolve(Response.json({}))),
  });
  expect(missingId.outcome).toEqual({
    status: "unconfirmed",
    reason: "upstream_unreadable",
  });
});

test("a Clerk id succeeds and every feedback input property is described", async () => {
  const result = await submit();
  expect(result.outcome).toEqual({ feedback_id: "fbk_unit" });
  const properties = FEEDBACK_TOOL.inputSchema.properties as Record<
    string,
    { description?: unknown }
  >;
  for (const property of Object.values(properties))
    expect(
      typeof property.description === "string" &&
        property.description.trim().length > 0,
    ).toBe(true);
});
