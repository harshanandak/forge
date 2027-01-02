import { expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { payload } from "../../../field-reports/test/fixtures.ts";
import { decodeFieldReportBatch } from "../../../field-reports/src/contract.ts";
import { createReportPost } from "../../../src/adapters/http/report-post.ts";
import type { ReportPostRequest } from "../../../src/adapters/http/report-post.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import {
  REPORT_POST_TIMEOUT_MS,
  type ReportPostInput,
  type ReportPostOutcome,
} from "../../../src/ports/http-post.ts";
import {
  chunkStream,
  enc,
  errorBody,
  neverResponse,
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
    ["wrong digest", receiptResponse(receiptBody(DAY, "b".repeat(64)))],
    ["missing", receiptResponse(`{"day":"${DAY}"}`)],
    ["malformed", receiptResponse("{")],
    ["invalid utf8", new Response(new Uint8Array([0xc3, 0x28]))],
  ];
  for (const [name, response] of receipts) {
    const { net, outcome } = await run(() => response);
    expect(outcome, name).toEqual({ kind: "protocol" });
    expect(net.calls, name).toHaveLength(1);
  }
  const errors: [number, string, ReportPostOutcome["kind"]][] = [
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
  }
  const wrongError = await run(
    () => new Response(errorBody(SECRET), { status: 400 }),
  );
  expect(wrongError.outcome).toEqual({ kind: "protocol" });
  const quotas: [Record<string, string>, string | null][] = [
    [{ "retry-after": "3600" }, "3600"],
    [{}, null],
    [{ "retry-after": "x".repeat(65) }, null],
  ];
  for (const [headers, retryAfter] of quotas) {
    const denied = await run(
      () => new Response(errorBody("quota_exceeded"), { status: 429, headers }),
    );
    expect(denied.outcome).toEqual({ kind: "quota_exceeded", retryAfter });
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
  const ctl = new AbortController();
  const aborting: Handler = (call) => (
    queueMicrotask(() => ctl.abort()),
    neverResponse(call)
  );
  const pendingInput = { ...input, signal: ctl.signal };
  const pending = await run(aborting, undefined, pendingInput);
  expect(pending.outcome).toEqual({ kind: "cancelled" });
  expect(pending.net.calls).toHaveLength(1);
  const stalled = await run(neverResponse, 40);
  expect(stalled.outcome).toEqual({ kind: "retryable" });
  let bodyCancelled = false;
  const stalledRead = await run(
    () => new Response(stalledBody(() => void (bodyCancelled = true))),
    40,
  );
  expect(stalledRead.outcome).toEqual({ kind: "retryable" });
  expect(bodyCancelled).toBe(true);
});

test("sender-cancels-already-aborted-response-body-once", async () => {
  const controller = new AbortController();
  let pulled = 0;
  let cancelled = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(stream) {
        pulled++;
        stream.enqueue(enc(receiptBody(DAY, DIGEST)));
        stream.close();
      },
      cancel() {
        cancelled++;
      },
    },
    { highWaterMark: 0 },
  );
  const { net, outcome } = await run(
    () => {
      controller.abort();
      return new Response(body, {
        status: 200,
        headers: { "x-forge-field-reports": "forge.field-reports/1" },
      });
    },
    undefined,
    { ...input, signal: controller.signal },
  );
  expect(outcome).toEqual({ kind: "cancelled" });
  expect(net.calls).toHaveLength(1);
  expect(pulled).toBe(0);
  expect(cancelled).toBe(1);
});
test("sender-response-cap-2kib", async () => {
  const padded = receiptBody(DAY, DIGEST).padEnd(2_048);
  const exact = await run(() => receiptResponse(padded));
  expect(exact.outcome.kind).toBe("acknowledged");
  for (const [status, expected] of [
    [200, "protocol"],
    [503, "retryable"],
  ] as const) {
    let pulled = 0;
    let cancelled = false;
    const chunks = Array.from({ length: 128 }, () => enc("x".repeat(512)));
    const streamed = await run(
      () =>
        new Response(
          chunkStream(
            chunks,
            () => void (cancelled = true),
            () => void (pulled += 512),
          ),
          { status, headers: { "content-length": "10" } },
        ),
    );
    expect(streamed.outcome.kind, String(status)).toBe(expected);
    expect(cancelled, String(status)).toBe(true);
    expect(pulled, String(status)).toBeLessThanOrEqual(3_072);
  }
});

test("sender-redirect-fails-closed", async () => {
  for (const status of [301, 302, 303, 307, 308]) {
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
    expect(
      [net.calls[0]?.init.body, net.calls[0]?.init.redirect],
      String(status),
    ).toEqual([input.body, "manual"]);
  }
  const offline = await run(() => {
    throw new Error("offline");
  });
  expect(offline.outcome).toEqual({ kind: "retryable" });
  const timeout = await run(neverResponse, 40);
  expect(timeout.outcome).toEqual({ kind: "retryable" });
});

test("sender-canonical-digest-equals-sent-bytes", async () => {
  const built = await decodeFieldReportBatch(
    enc(JSON.stringify(payload())),
    NOW,
  );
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
  const sha = createHash("sha256").update(built.body).digest("hex");
  expect(sha).toBe(built.digest);
});
