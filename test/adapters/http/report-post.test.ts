import { expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { payload } from "../../../../field-reports/test/fixtures.ts";
import { buildFieldReportBatch } from "../../../src/blocks/report/export.ts";
import { createReportPost } from "../../../src/adapters/http/report-post.ts";
import type { ReportPostRequest } from "../../../src/adapters/http/report-post.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import {
  REPORT_POST_MAX_RESPONSE_BYTES,
  REPORT_POST_TIMEOUT_MS,
  type ReportPostInput,
} from "../../../src/ports/http-post.ts";
import {
  chunkStream,
  enc,
  errorBody,
  neverRequest,
  receiptBody,
  receiptResponse,
  scriptedRequest,
  stalledBody,
} from "./report-post.fixture.ts";

setDefaultTimeout(30_000);
const ORIGIN = "https://field-reports.invalid";
const DAY = "2026-11-30";
const NOW = Date.parse("2026-12-01T01:00:00Z");
const DIGEST = "a".repeat(64);
const SECRET = "SERVER-TEXT-THAT-MUST-NOT-APPEAR";
const input: ReportPostInput = { body: "{}", day: DAY, digest: DIGEST };
type Handler = Parameters<typeof scriptedRequest>[0];
const make = (request: ReportPostRequest, timeoutMs?: number) =>
  createReportPost({
    origin: ORIGIN,
    request,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
async function run(
  handler: Handler,
  timeoutMs?: number,
  call: ReportPostInput = input,
) {
  const net = scriptedRequest(handler);
  const outcome = await make(net.request, timeoutMs).post(call);
  return { net, outcome };
}

test("sender-sends-json-content-type", async () => {
  expect(REPORT_POST_TIMEOUT_MS).toBe(5_000);
  expect(REPORT_POST_MAX_RESPONSE_BYTES).toBe(2_048);
  expect(() => createReportPost({ origin: "http://x.invalid" })).toThrowError(
    ForgeFailure,
  );
  const body = '{"note":"héllo"}';
  const { net, outcome } = await run(
    () => receiptResponse(receiptBody(DAY, DIGEST)),
    undefined,
    { ...input, body },
  );
  expect(outcome).toEqual({ kind: "acknowledged", day: DAY, digest: DIGEST });
  expect(net.calls).toHaveLength(1);
  expect(net.calls[0]?.url).toBe(`${ORIGIN}/v1/batches`);
  expect(net.calls[0]?.init.method).toBe("POST");
  expect(net.calls[0]?.init.body).toBe(body);
  expect(net.calls[0]?.init.headers).toEqual({
    "content-type": "application/json; charset=utf-8",
    accept: "application/json",
  });
});

test("sender_bounds_http_and_classifies_receipts", async () => {
  const receipts: [string, Response][] = [
    ["wrong header", new Response(receiptBody(DAY, DIGEST))],
    ["wrong day", receiptResponse(receiptBody("2026-11-29", DIGEST))],
    ["missing", receiptResponse(`{"day":"${DAY}"}`)],
    ["malformed", receiptResponse("{")],
    ["invalid utf8", new Response(new Uint8Array([0xc3, 0x28]))],
  ];
  for (const [name, response] of receipts) {
    const { net, outcome } = await run(() => response.clone());
    expect(outcome, name).toEqual({ kind: "protocol" });
    expect(net.calls, name).toHaveLength(1);
  }
  const errors: [number, string, string][] = [
    [400, "invalid_batch", "invalid_batch"],
    [413, "payload_too_large", "payload_too_large"],
    [409, "batch_conflict", "batch_conflict"],
    [415, "unsupported_media_type", "unsupported_media_type"],
    [404, "not_found", "not_found"],
    [405, "method_not_allowed", "method_not_allowed"],
    [503, "unavailable", "retryable"],
    [418, "teapot", "protocol"],
  ];
  for (const [status, error, expected] of errors) {
    const { outcome } = await run(
      () => new Response(errorBody(error), { status }),
    );
    expect(outcome.kind, error).toBe(expected);
    expect(JSON.stringify(outcome)).not.toContain(SECRET);
  }
  const wrongError = await run(
    () => new Response(errorBody(SECRET), { status: 400 }),
  );
  expect(wrongError.outcome).toEqual({ kind: "protocol" });
  const quota = await run(
    () =>
      new Response(errorBody("quota_exceeded"), {
        status: 429,
        headers: { "retry-after": "3600" },
      }),
  );
  expect(quota.outcome).toEqual({
    kind: "quota_exceeded",
    retryAfter: "3600",
  });
  for (const headers of [{}, { "retry-after": "x".repeat(65) }]) {
    const denied = await run(
      () => new Response(errorBody("quota_exceeded"), { status: 429, headers }),
    );
    expect(denied.outcome).toEqual({
      kind: "quota_exceeded",
      retryAfter: null,
    });
  }
  const thrown = await run(() => {
    throw new Error(`connect failed ${SECRET}`);
  });
  expect(thrown.outcome).toEqual({ kind: "retryable" });
  expect(JSON.stringify(thrown.outcome)).not.toContain(SECRET);
  const ok = () => receiptResponse(receiptBody(DAY, DIGEST));
  const badFrozen = await run(ok, undefined, { ...input, digest: "not-hex" });
  expect(badFrozen.outcome).toEqual({ kind: "protocol" });
  expect(badFrozen.net.calls).toHaveLength(0);
  const aborted = new AbortController();
  aborted.abort();
  const cancelled = await run(ok, undefined, {
    ...input,
    signal: aborted.signal,
  });
  expect(cancelled.outcome).toEqual({ kind: "cancelled" });
  expect(cancelled.net.calls).toHaveLength(0);
  const late = new AbortController();
  const body = stalledBody(
    () => undefined,
    () => queueMicrotask(() => late.abort()),
  );
  const during = await run(() => new Response(body), undefined, {
    ...input,
    signal: late.signal,
  });
  expect(during.outcome).toEqual({ kind: "cancelled" });
  expect(during.net.calls).toHaveLength(1);
  const stalled = await run(neverRequest, 40);
  expect(stalled.outcome).toEqual({ kind: "retryable" });
  expect(stalled.net.calls).toHaveLength(1);
  let bodyCancelled = false;
  const stalledRead = await run(
    () => new Response(stalledBody(() => void (bodyCancelled = true))),
    40,
  );
  expect(stalledRead.outcome).toEqual({ kind: "retryable" });
  expect(bodyCancelled).toBe(true);
});

test("sender-response-cap-2kib", async () => {
  const padded = receiptBody(DAY, DIGEST).padEnd(2_048);
  expect(enc(padded)).toHaveLength(2_048);
  const exact = await run(() => receiptResponse(padded));
  expect(exact.outcome).toEqual({
    kind: "acknowledged",
    day: DAY,
    digest: DIGEST,
  });
  let pulled = 0;
  let cancelled = false;
  const chunks = Array.from({ length: 64 }, () => enc("x".repeat(1_024)));
  const streamed = await run(
    () =>
      new Response(
        chunkStream(
          chunks,
          () => void (cancelled = true),
          () => void (pulled += 1_024),
        ),
        { headers: { "content-length": "10" } },
      ),
  );
  expect(streamed.outcome).toEqual({ kind: "protocol" });
  expect(streamed.net.calls).toHaveLength(1);
  expect(cancelled).toBe(true);
  expect(pulled).toBeLessThanOrEqual(3_072);
});

test("sender-redirect-fails-closed", async () => {
  for (const status of [301, 302, 307, 308]) {
    const { net, outcome } = await run((_call, index) =>
      index === 0
        ? new Response("elsewhere", {
            status,
            headers: { location: "https://evil.invalid/steal" },
          })
        : receiptResponse(receiptBody(DAY, DIGEST)),
    );
    expect(outcome, String(status)).toEqual({ kind: "protocol" });
    expect(net.calls, String(status)).toHaveLength(1);
    expect(net.calls[0]?.init.body).toBe(input.body);
    expect(JSON.stringify(outcome)).not.toContain("evil.invalid");
  }
  const offline = await run(() => {
    throw new Error("offline");
  });
  expect(offline.outcome).toEqual({ kind: "retryable" });
  const timeout = await run(neverRequest, 40);
  expect(timeout.outcome).toEqual({ kind: "retryable" });
});

test("sender-canonical-digest-equals-sent-bytes", async () => {
  const built = await buildFieldReportBatch(payload(), NOW);
  expect(built.rejectedRows).toEqual([]);
  const { net, outcome } = await run(
    () => receiptResponse(receiptBody(DAY, built.digest)),
    undefined,
    { body: built.body, day: DAY, digest: built.digest },
  );
  expect(outcome).toEqual({
    kind: "acknowledged",
    day: DAY,
    digest: built.digest,
  });
  expect(net.calls[0]?.init.body).toBe(built.body);
  expect(createHash("sha256").update(built.body).digest("hex")).toBe(
    built.digest,
  );
});
