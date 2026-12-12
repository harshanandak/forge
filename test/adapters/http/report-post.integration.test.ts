import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { decodeFieldReportBatch } from "../../../../field-reports/src/contract.ts";
import { createWorker } from "../../../../field-reports/src/worker.ts";
import {
  ingestMigration,
  LocalD1,
  usageMigration,
} from "../../../../field-reports/test/d1.ts";
import {
  DAY,
  IP,
  KEYRING,
  NOW,
  payload,
  request,
} from "../../../../field-reports/test/fixtures.ts";
import { directApproval } from "../../../src/assembly/approval.ts";
import type { LocalState } from "../../../src/assembly/state.ts";
import { deliverFrozenReport } from "../../../src/assembly/report-delivery-http.ts";
import { prepareSendSession } from "../../../src/assembly/report-delivery-state.ts";
import { observeSharing } from "../../../src/assembly/report-sharing-observations.ts";
import {
  prepareReportSharing,
  SHARING_NAMESPACE as NS,
  sharingTimestamp,
} from "../../../src/assembly/report-sharing.ts";
import { createReportPost } from "../../../src/adapters/http/report-post.ts";
import type { ReportPostRequest } from "../../../src/adapters/http/report-post.ts";
import type { ReportPostInput } from "../../../src/ports/http-post.ts";
import {
  reportFixture,
  withDeviceReportState,
} from "../../blocks/report/fixtures.ts";
import {
  chunkStream,
  enc,
  FakeReportPost,
  receiptBody,
  receiptResponse,
  scriptedRequest,
} from "./report-post.fixture.ts";

setDefaultTimeout(30_000);
const SECRET = "synthetic private error";
const actor = { kind: "human", id: "fixture" } as const;
const dig = "a".repeat(64);
const rr = receiptResponse;
type Wrap = (response: Response, index: number) => Response | Promise<Response>;
const fresh = () => new LocalD1([ingestMigration, usageMigration]);
const p = (n = 1, f = [1], d = DAY, c = 1) =>
  JSON.stringify(payload(n, f, d, c));
function makeEnv(db: LocalD1, denied: () => boolean = () => false) {
  return {
    DB: db,
    HMAC_KEYS: KEYRING,
    RATE_LIMIT: { limit: () => Promise.resolve({ success: !denied() }) },
  };
}
function boundary(
  db: LocalD1,
  denied: () => boolean = () => false,
  wrap?: Wrap,
) {
  const worker = createWorker(() => NOW);
  const env = makeEnv(db, denied);
  return scriptedRequest(async (call, index) => {
    const incoming = new Request("https://example.invalid/v1/batches", {
      method: "POST",
      headers: { ...call.init.headers, "CF-Connecting-IP": IP },
      body: call.init.body,
    });
    const response = await worker.fetch(incoming, env);
    return wrap === undefined ? response : wrap(response, index);
  });
}
const dropFirst: Wrap = (response, index) =>
  index === 0
    ? Response.json({ error: "unavailable" }, { status: 503 })
    : response;
const postFor = (request: ReportPostRequest) =>
  createReportPost({ origin: "https://field-reports.invalid", request });
async function frozenFor(body: string): Promise<ReportPostInput> {
  const decoded = await decodeFieldReportBatch(enc(body), NOW);
  return { body: decoded.body, day: decoded.batch.day, digest: decoded.digest };
}
const one = (db: LocalD1, sql: string) =>
  db.sqlite.query(sql).get() as { n: number };
function counts(db: LocalD1) {
  return {
    batches: one(db, "SELECT COUNT(*) AS n FROM ingest_batches").n,
    rows: one(db, "SELECT COUNT(*) AS n FROM report_days").n,
    charges: one(db, "SELECT COALESCE(SUM(batches),0) AS n FROM admission_days")
      .n,
  };
}
const admission = (db: LocalD1) =>
  db.sqlite
    .query("SELECT kind,batches,rows FROM admission_days ORDER BY kind")
    .all();
const prepare = (state: LocalState, device: string, mode: "on" | "off") =>
  prepareReportSharing(
    state,
    device,
    "report.share",
    { mode },
    new AbortController().signal,
  );
async function evidence(
  state: LocalState,
  device: string,
  done: Awaited<ReturnType<typeof prepare>>,
) {
  const holder = await state.acquire(true);
  try {
    return directApproval({
      state: holder.value!.client("~builtin/sharing-test-approval", actor),
      op: "report.share",
      input: done.binding,
      deviceRoot: device,
      projectRoot: device,
      method: "attended-code",
      ask: done.ask,
      relay: { harness: "fixture", id: "fixture", pid: 1 },
    });
  } finally {
    await holder.close();
  }
}
async function toggle(state: LocalState, device: string, mode: "on" | "off") {
  const done = await prepare(state, device, mode);
  await done.apply(await evidence(state, device, done));
}

test("admission_status_matrix", async () => {
  const db = fresh();
  try {
    const post = postFor(boundary(db).request);
    const input = await frozenFor(p());
    const ack = { kind: "acknowledged", day: DAY, digest: input.digest };
    const [first, second] = await Promise.all([
      post.post(input),
      post.post(input),
    ]);
    expect(first).toEqual(ack);
    expect(second).toEqual(ack);
    expect((await post.post(await frozenFor(p(1, [1], DAY, 2)))).kind).toBe(
      "batch_conflict",
    );
    expect(counts(db)).toEqual({ batches: 1, rows: 1, charges: 2 });
    expect(admission(db)).toEqual([
      { kind: "global", batches: 1, rows: 1 },
      { kind: "ip", batches: 1, rows: 1 },
    ]);
    const created = scriptedRequest(() =>
      rr(receiptBody(DAY, input.digest), 201),
    );
    expect((await postFor(created.request).post(input)).kind).toBe("protocol");
  } finally {
    db.sqlite.close();
  }
});

test("lost_response_throttled_replay", async () => {
  const db = fresh();
  try {
    let denied = false;
    const post = postFor(boundary(db, () => denied, dropFirst).request);
    const input = await frozenFor(p());
    expect((await post.post(input)).kind).toBe("retryable");
    expect(counts(db)).toEqual({ batches: 1, rows: 1, charges: 2 });
    denied = true;
    const calls = db.calls;
    const binds = db.bindings.length;
    expect(await post.post(input)).toEqual({
      kind: "quota_exceeded",
      retryAfter: null,
    });
    expect(db.calls).toBe(calls);
    expect(db.bindings).toHaveLength(binds);
    db.sqlite.run(
      "UPDATE admission_days SET batches=1000,rows=10000 WHERE kind='global'",
    );
    const before = counts(db);
    denied = false;
    expect(await post.post(input)).toEqual({
      kind: "acknowledged",
      day: DAY,
      digest: input.digest,
    });
    expect(counts(db)).toEqual(before);
  } finally {
    db.sqlite.close();
  }
});

test("disconnect_on_both_sides_of_commit", async () => {
  const input = await frozenFor(p());
  const upDb = fresh();
  try {
    const worker = createWorker(() => NOW);
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc('{"schemaVersion":'));
        controller.error(new Error(SECRET));
      },
    });
    const net = scriptedRequest(() =>
      worker.fetch(request(broken), makeEnv(upDb)),
    );
    expect((await postFor(net.request).post(input)).kind).toBe("invalid_batch");
    expect(upDb.calls).toBe(0);
    expect(upDb.bindings).toEqual([]);
  } finally {
    upDb.sqlite.close();
  }
  const db = fresh();
  try {
    const post = postFor(boundary(db, () => false, dropFirst).request);
    expect((await post.post(input)).kind).toBe("retryable");
    expect((await post.post(input)).kind).toBe("acknowledged");
    expect(counts(db)).toEqual({ batches: 1, rows: 1, charges: 2 });
  } finally {
    db.sqlite.close();
  }
  const failDb = fresh();
  try {
    failDb.sqlite.exec(
      `CREATE TRIGGER fail_second BEFORE INSERT ON report_days
       WHEN (SELECT COUNT(*) FROM report_days)=1
       BEGIN SELECT RAISE(ABORT,'${SECRET}'); END`,
    );
    const two = await frozenFor(p(1, [1, 2]));
    const post = postFor(boundary(failDb).request);
    const failed = await post.post(two);
    expect(failed).toEqual({ kind: "retryable" });
    expect(JSON.stringify(failed)).not.toContain(SECRET);
    expect(counts(failDb)).toEqual({ batches: 0, rows: 0, charges: 0 });
    failDb.sqlite.exec("DROP TRIGGER fail_second");
  } finally {
    failDb.sqlite.close();
  }
});

test("admission_and_rank_boundaries", async () => {
  const db = fresh();
  try {
    const post = postFor(boundary(db).request);
    const bodies = [
      JSON.stringify({ ...payload(), secret: "x" }),
      p(
        1,
        Array.from({ length: 51 }, (_, i) => i + 1),
      ),
      p(1, [1], "2026-12-01"),
      p(1, [1], "2026-11-23"),
    ];
    for (const body of bodies) {
      const day = JSON.parse(body).day as string;
      expect((await post.post({ body, day, digest: dig })).kind).toBe(
        "invalid_batch",
      );
    }
    expect(db.calls).toBe(0);
    expect(db.bindings).toEqual([]);
    const worker = createWorker(() => NOW);
    const env = makeEnv(db);
    const gz = await worker.fetch(
      request(p(), { "Content-Encoding": "gzip" }),
      env,
    );
    expect(gz.status).toBe(415);
    expect(db.calls).toBe(0);
    const valid = await frozenFor(p());
    const over = {
      body: p().padEnd(48 * 1024 + 1),
      day: DAY,
      digest: valid.digest,
    };
    expect(await post.post(over)).toEqual({ kind: "payload_too_large" });
    expect(db.calls).toBe(0);
    const seven = await frozenFor(p(2, [1], "2026-11-24"));
    expect((await post.post(seven)).kind).toBe("acknowledged");
  } finally {
    db.sqlite.close();
  }
});

test("receipt_and_conflict_matrix", async () => {
  const dup = `{"day":"${DAY}","day":"${DAY}","digest":"${dig}"}`;
  const extra = JSON.stringify({ day: DAY, digest: dig, x: 1 });
  const call = { body: "{}", day: DAY, digest: dig };
  const raw = (body: string, status = 200, headers = {}) =>
    new Response(body, { status, headers });
  const cases: [string, Response, string][] = [
    ["duplicate", rr(dup), "protocol"],
    ["extra", rr(extra), "protocol"],
    ["wrong digest", rr(receiptBody(DAY, "b".repeat(64))), "protocol"],
    ["conflict", raw('{"error":"batch_conflict"}', 409), "batch_conflict"],
  ];
  for (const [name, response, expected] of cases) {
    const net = scriptedRequest(() => response.clone());
    const outcome = await postFor(net.request).post(call);
    expect(outcome.kind, name).toBe(expected);
    expect(net.calls, name).toHaveLength(1);
  }
  let cancelled = false;
  const chunks = Array.from({ length: 8 }, () => enc("x".repeat(1_024)));
  const body = chunkStream(chunks, () => void (cancelled = true));
  const net = scriptedRequest(() => new Response(body));
  expect((await postFor(net.request).post(call)).kind).toBe("protocol");
  expect(cancelled).toBe(true);
  expect(net.calls).toHaveLength(1);
});

test("sender_revalidates_epoch_and_policy_before_transmit", async () => {
  const dayMs = 86_400_000;
  const start = Date.UTC(2026, 11, 1) + 12 * 3_600_000;
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    using fixture = reportFixture();
    await withDeviceReportState(fixture.device, async (state) => {
      await toggle(state, fixture.device, "on");
      const owner = (await state.open(true))!;
      observeSharing(
        owner,
        undefined,
        {
          labels: [],
          context: { forgeVersion: "0.0.12", harness: "cli", os: "linux" },
          now: () => start,
        },
        "fp1:" + (1).toString(16).padStart(64, "0"),
        "bug",
      );
      const session = await prepareSendSession(owner, { now: start + dayMs });
      const day = sharingTimestamp(session!.frozen.day).slice(0, 10);
      const ack = {
        kind: "acknowledged",
        day,
        digest: session!.frozen.digest,
      } as const;
      const fake = new FakeReportPost([ack]);
      expect((await deliverFrozenReport(owner, session!, fake)).kind).toBe(
        "acknowledged",
      );
      expect(fake.calls[0]?.body).toBe(session!.frozen.body);
      await toggle(state, fixture.device, "off");
      expect((await deliverFrozenReport(owner, session!, fake)).kind).toBe(
        "stale",
      );
      expect(fake.calls).toHaveLength(1);
      expect(owner.lease(NS, "send")?.releasedAt).toBeDefined();
    });
  } finally {
    clock.mockRestore();
  }
});
