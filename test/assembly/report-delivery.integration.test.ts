import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeFieldReportBatch } from "../../field-reports/src/contract.ts";
import { createWorker } from "../../field-reports/src/worker.ts";
import {
  ingestMigration,
  LocalD1,
  usageMigration,
} from "../../field-reports/test/d1.ts";
import { IP, KEYRING } from "../../field-reports/test/fixtures.ts";
import { directApproval } from "../../src/assembly/approval.ts";
import {
  createReportPost,
  type ReportPostRequest,
} from "../../src/adapters/http/report-post.ts";
import {
  acknowledge,
  recordOutcome,
  releaseSendSession,
  reserveAttempt,
} from "../../src/assembly/report-delivery.ts";
import {
  prepareSendSession,
  SEND_SUBJECT,
  type SenderRecord,
  type SendSession,
} from "../../src/assembly/report-delivery-state.ts";
import { observeSharing } from "../../src/assembly/report-sharing-observations.ts";
import {
  prepareReportSharing,
  SHARING_NAMESPACE as NS,
  sharingTimestamp,
} from "../../src/assembly/report-sharing.ts";
import type { LocalState } from "../../src/assembly/state.ts";
import type { StateOwner } from "../../src/core/state/index.ts";
import type { ReportPostOutcome } from "../../src/ports/http-post.ts";
import {
  reportFixture,
  withDeviceReportState,
} from "../blocks/report/fixtures.ts";
import { enc, FakeReportPost } from "../adapters/http/report-post.fixture.ts";
import { openFileD1 } from "./report-delivery.fixture.ts";
setDefaultTimeout(30_000);
const actor = { kind: "human", id: "fixture" } as const;
const context = { forgeVersion: "0.0.12", harness: "cli", os: "linux" };
const start = Date.UTC(2026, 11, 1) + 12 * 3_600_000;
const dayMs = 86_400_000;
const H = 3_600_000;
const startDay = Math.floor(start / dayMs);
const iso = (ms: number) => new Date(ms).toISOString();
const fixturePath = fileURLToPath(
  new URL("./report-delivery.fixture.ts", import.meta.url),
);
type Fields = Record<string, unknown>;
type PendingDay = { day: number; rows: unknown[] };
const fp = (n: number) => "fp1:" + n.toString(16).padStart(64, "0");
const leaseOf = (o: StateOwner) => o.lease(NS, SEND_SUBJECT);
const frozenOf = (o: StateOwner) => o.getPrivate(NS, "frozen");
const senderOf = (o: StateOwner) => o.get(NS, "sender");
const senderValue = (o: StateOwner) => senderOf(o)?.value as SenderRecord;
const pendingDays = (o: StateOwner) => {
  const v = o.getPrivate(NS, "pending")?.value;
  return Array.isArray(v) ? (v as PendingDay[]).map((d) => d.day) : [];
};
const markers = (o: StateOwner) => JSON.stringify([o.list(NS), o.events(NS)]);
const snapshotOf = (o: StateOwner) =>
  JSON.stringify([
    o.list(NS),
    o.getPrivate(NS, "pending"),
    o.getPrivate(NS, "frozen"),
    o.getPrivate(NS, "identity"),
    o.get(NS, "clock"),
    leaseOf(o),
  ]);
const send = (o: StateOwner, now: number) => prepareSendSession(o, { now });
const file = (o: StateOwner, now: number, i = 1) =>
  observeSharing(
    o,
    undefined,
    { labels: [], context, now: () => now },
    fp(i),
    "bug",
  );
async function ready(o: StateOwner, now: number) {
  const s = await send(o, now);
  expect(s).toBeDefined();
  expect(reserveAttempt(o, s!, now)).toBe(true);
  return s!;
}
const releaseOk = (o: StateOwner, s: SendSession) =>
  expect(releaseSendSession(o, s)).toBe(true);
const expectSender = (o: StateOwner, want: Partial<SenderRecord>) =>
  expect(senderValue(o)).toMatchObject(want);
const expectNext = (
  o: StateOwner,
  attempts: number,
  code: string,
  nextAttemptAt: string | null,
) => expectSender(o, { attempts, code, nextAttemptAt });
const recordOk = (
  o: StateOwner,
  s: SendSession,
  outcome: ReportPostOutcome,
  now: number,
  jitter?: number,
) => expect(recordOutcome(o, s, outcome, { now, jitter })).toBe(true);
const receiptOf = (s: SendSession) => ({
  day: sharingTimestamp(s.frozen.day).slice(0, 10),
  digest: s.frozen.digest,
});
const ackOutcome = (s: SendSession): ReportPostOutcome => ({
  kind: "acknowledged",
  ...receiptOf(s),
});
const acknowledgedCount = (o: StateOwner) =>
  o
    .events(NS)
    .filter(
      ({ key, data }) =>
        key === "sender" && (data as Fields).code === "acknowledged",
    ).length;
const expectRetained = (o: StateOwner, s: SendSession) => {
  expect(frozenOf(o)?.value).toEqual(s.frozen);
  expect(pendingDays(o)).toEqual([s.frozen.day]);
};
const expectSuppressed = (o: StateOwner, s: SendSession, code: string) => {
  expectSender(o, {
    attempts: 1,
    code,
    nextAttemptAt: sharingTimestamp(startDay + 8),
  });
  expectRetained(o, s);
};
async function suppressedCase(
  o: StateOwner,
  outcome: ReportPostOutcome,
  code: string,
) {
  file(o, start, 1);
  const now = start + dayMs;
  const s = await ready(o, now);
  recordOk(o, s, outcome, now);
  expectSuppressed(o, s, code);
  releaseOk(o, s);
}
const expectDropped = (o: StateOwner, code: string) => {
  expect(frozenOf(o)).toBeUndefined();
  expect(pendingDays(o)).toEqual([]);
  expectSender(o, { attempts: 1, code, nextAttemptAt: null });
};
async function toggle(state: LocalState, device: string, mode: "on" | "off") {
  const prepared = await prepareReportSharing(
    state,
    device,
    "report.share",
    {
      mode,
    },
    new AbortController().signal,
  );
  const holder = await state.acquire(true);
  try {
    await prepared.apply(
      directApproval({
        state: holder.value!.client("~builtin/sharing-test-approval", actor),
        op: "report.share",
        input: prepared.binding,
        deviceRoot: device,
        projectRoot: device,
        method: "attended-code",
        ask: prepared.ask,
        relay: { harness: "fixture", id: "fixture", pid: 1 },
      }),
    );
  } finally {
    await holder.close();
  }
}
async function withConsent(
  run: (s: LocalState, o: StateOwner, d: string) => unknown,
) {
  using fixture = reportFixture();
  await withDeviceReportState(fixture.device, async (state) => {
    await toggle(state, fixture.device, "on");
    await run(state, (await state.open(true))!, fixture.device);
  });
}
let setClock = (_ms: number): void => undefined;
async function clocked(run: () => Promise<void>) {
  const clock = spyOn(Date, "now").mockReturnValue(start);
  setClock = (ms) => void clock.mockReturnValue(ms);
  try {
    await run();
  } finally {
    setClock = () => undefined;
    clock.mockRestore();
  }
}
const freshDb = () => new LocalD1([ingestMigration, usageMigration]);
function boundaryRequest(
  db: LocalD1,
  now: number,
  opts: { dropFirst?: boolean; noIp?: boolean } = {},
): ReportPostRequest {
  const worker = createWorker(() => now);
  let index = 0;
  return async (_url, init) => {
    const incoming = new Request("https://example.invalid/v1/batches", {
      method: "POST",
      headers: {
        ...init.headers,
        ...(opts.noIp ? {} : { "CF-Connecting-IP": IP }),
      },
      body: init.body,
    });
    const res = await worker.fetch(incoming, {
      DB: db,
      HMAC_KEYS: KEYRING,
      RATE_LIMIT: { limit: () => Promise.resolve({ success: true }) },
    });
    return opts.dropFirst && index++ === 0
      ? Response.json({ error: "unavailable" }, { status: 503 })
      : res;
  };
}
const postFor = (request: ReportPostRequest) =>
  createReportPost({ origin: "https://field-reports.invalid", request });
const workerPost = (
  db: LocalD1,
  now: number,
  opts?: { dropFirst?: boolean; noIp?: boolean },
) => postFor(boundaryRequest(db, now, opts));
const count = (db: LocalD1, sql: string) =>
  (db.sqlite.query(sql).get() as { n: number }).n;
const counts = (db: LocalD1) => ({
  batches: count(db, "SELECT COUNT(*) AS n FROM ingest_batches"),
  rows: count(db, "SELECT COUNT(*) AS n FROM report_days"),
});
async function changedInput(body: string, now: number) {
  const decoded = await decodeFieldReportBatch(enc(body), now);
  const batch = JSON.parse(decoded.body) as { reports: { count: number }[] };
  batch.reports[0]!.count += 1;
  const changed = await decodeFieldReportBatch(enc(JSON.stringify(batch)), now);
  return { body: changed.body, day: changed.batch.day, digest: changed.digest };
}
type Kid = { child: ChildProcess; output: () => string; done: Promise<string> };
function spawnFixture(args: readonly string[]): Kid {
  const child = spawn(process.execPath, [fixturePath, ...args], {
    windowsHide: true,
  });
  let text = "";
  const add = (c: Buffer) => void (text += c.toString());
  child.stdout?.on("data", add);
  child.stderr?.on("data", add);
  const done = new Promise<string>((r) => child.once("close", () => r(text)));
  return { child, output: () => text, done };
}
const outputText = (kid: Kid, text: string) =>
  new Promise<void>((resolve) => {
    const check = () => (kid.output().includes(text) ? resolve() : undefined);
    kid.child.stdout?.on("data", check);
    kid.child.once("close", check);
    check();
  });
const firstJson = (text: string): Fields =>
  JSON.parse(text.split("\n").find((l) => l.trim()) ?? "{}") as Fields;
test("sender_retry_delays_and_batch_conflict_preserve_identity", async () => {
  await clocked(async () => {
    await withConsent(async (_s, o) => {
      file(o, start, 1);
      const now = start + dayMs;
      const first = await ready(o, now);
      const frozen = first.frozen;
      expectNext(o, 1, "dispatched", iso(now + H));
      expect(reserveAttempt(o, first, now)).toBe(true);
      releaseOk(o, first);
      let at = now + H;
      const steps = [
        { kind: "retryable", jitter: 0.1, delay: 4 * H * 1.1, attempts: 2 },
        { kind: "retryable", jitter: 0, delay: 12 * H, attempts: 3 },
        { kind: "cancelled", jitter: 0, delay: 24 * H, attempts: 4 },
        { kind: "retryable", jitter: 0.1, delay: 24 * H * 1.1, attempts: 5 },
      ] as const;
      for (const step of steps) {
        setClock(at);
        const s = await ready(o, at);
        expect(s.frozen).toEqual(frozen);
        recordOk(o, s, { kind: step.kind }, at, step.jitter);
        expectNext(o, step.attempts, "network_error", iso(at + step.delay));
        expectRetained(o, s);
        releaseOk(o, s);
        at += step.delay;
      }
    });
    setClock(start);
    await withConsent(async (_s, o) => {
      await suppressedCase(o, { kind: "batch_conflict" }, "batch_conflict");
      const frozen = frozenOf(o)?.value as { body: string; digest: string };
      expect(markers(o)).not.toContain(frozen.body);
      expect(markers(o)).not.toContain(frozen.digest);
      const now = start + dayMs;
      const generation = leaseOf(o)?.generation;
      setClock(now + 2 * H);
      expect(await send(o, now + 2 * H)).toBeUndefined();
      expect(leaseOf(o)?.generation).toBe(generation);
    });
  });
}, 30_000);
test("sender-429-without-retry-after-uses-1h", async () => {
  await clocked(async () => {
    const now = start + dayMs;
    const cases: [string | null, number][] = [
      [null, H],
      ["garbage", H],
      ["-30", H],
      ["90", H],
      ["7200", 2 * H],
      ["259200", 24 * H],
      [new Date(now + 2 * H).toUTCString(), 2 * H],
      [new Date(now + 100 * H).toUTCString(), 24 * H],
    ];
    for (const [retryAfter, delay] of cases) {
      await withConsent(async (_s, o) => {
        file(o, start, 1);
        const s = await ready(o, now);
        recordOk(o, s, { kind: "quota_exceeded", retryAfter }, now, 0.1);
        expectNext(o, 1, "quota_exceeded", iso(now + delay));
        expectRetained(o, s);
        releaseOk(o, s);
      });
    }
  });
}, 30_000);
test("sender-415-is-not-a-permanent-drop", async () => {
  await clocked(async () => {
    await withConsent((_, o) =>
      suppressedCase(
        o,
        { kind: "unsupported_media_type" },
        "unsupported_media_type",
      ),
    );
  });
}, 30_000);
test("sender-404-405-suppresses-not-drops", async () => {
  await clocked(async () => {
    for (const kind of ["not_found", "method_not_allowed", "protocol"] as const)
      await withConsent((_, o) => suppressedCase(o, { kind }, kind));
  });
}, 30_000);
test("sender-409-batch-conflict", async () => {
  const db = freshDb();
  try {
    await clocked(async () => {
      await withConsent(async (_s, o) => {
        file(o, start, 1);
        const now = start + dayMs;
        const s = await ready(o, now);
        const post = postFor(boundaryRequest(db, now));
        expect(
          (await post.post({ body: s.frozen.body, ...receiptOf(s) })).kind,
        ).toBe("acknowledged");
        const changed = await changedInput(s.frozen.body, now);
        const conflict = await post.post(changed);
        expect(conflict.kind).toBe("batch_conflict");
        recordOk(o, s, conflict, now);
        expectSuppressed(o, s, "batch_conflict");
        expect(counts(db)).toEqual({ batches: 1, rows: 1 });
        expect(markers(o)).not.toContain(changed.body);
        expect(markers(o)).not.toContain(s.frozen.digest);
        releaseOk(o, s);
      });
    });
  } finally {
    db.sqlite.close();
  }
}, 30_000);
test("sender-oversized-request-413", async () => {
  await clocked(async () => {
    await withConsent(async (_s, o) => {
      file(o, start, 1);
      const now = start + dayMs;
      const session = await send(o, now);
      expect(session).toBeDefined();
      const oversize = {
        version: 1 as const,
        day: session!.frozen.day,
        body: session!.frozen.body + " ".repeat(49_152),
        digest: session!.frozen.digest,
      };
      o.putMany(NS, [], actor, {
        private: [
          {
            key: "frozen",
            epoch: o.get(NS, "policy")!.revision,
            value: oversize,
          },
        ],
      });
      (session as { frozen: unknown }).frozen = oversize;
      const fake = new FakeReportPost([]);
      recordOk(o, session!, { kind: "payload_too_large" }, now);
      expect(fake.calls).toHaveLength(0);
      expectDropped(o, "payload_too_large");
      releaseOk(o, session!);
    });
    await withConsent(async (_s, o) => {
      file(o, start, 1);
      const now = start + dayMs;
      const s = await ready(o, now);
      const net: ReportPostRequest = () =>
        Promise.resolve(
          new Response(JSON.stringify({ error: "payload_too_large" }), {
            status: 413,
          }),
        );
      const outcome = await postFor(net).post({
        body: s.frozen.body,
        ...receiptOf(s),
      });
      expect(outcome.kind).toBe("payload_too_large");
      recordOk(o, s, outcome, now);
      expectDropped(o, "payload_too_large");
      releaseOk(o, s);
      const revision = senderOf(o)?.revision;
      expect(recordOutcome(o, s, outcome, { now })).toBe(false);
      expect(senderOf(o)?.revision).toBe(revision);
    });
  });
}, 30_000);
test("sender-day-age-0-and-8-rejected-locally", async () => {
  await clocked(async () => {
    await withConsent(async (_s, o) => {
      file(o, start, 1);
      expect(await send(o, start)).toBeUndefined();
      expect(leaseOf(o)).toBeUndefined();
      expect(frozenOf(o)).toBeUndefined();
      const s = await ready(o, start + dayMs);
      releaseOk(o, s);
      const generation = leaseOf(o)?.generation;
      setClock(start + 8 * dayMs);
      expect(await send(o, start + 8 * dayMs)).toBeUndefined();
      expect(leaseOf(o)?.generation).toBe(generation);
      expect(frozenOf(o)?.value).toEqual(s.frozen);
      file(o, start + 8 * dayMs, 9);
      expect(pendingDays(o)).toEqual([startDay + 8]);
    });
  });
}, 30_000);
test("sender-missing-client-ip-503-retries", async () => {
  const db = freshDb();
  try {
    await clocked(async () => {
      await withConsent(async (_s, o) => {
        file(o, start, 1);
        const now = start + dayMs;
        const s = await ready(o, now);
        const outcome = await workerPost(db, now, { noIp: true }).post({
          body: s.frozen.body,
          ...receiptOf(s),
        });
        expect(outcome.kind).toBe("retryable");
        expect(db.calls).toBe(0);
        recordOk(o, s, outcome, now, 0);
        expectNext(o, 1, "network_error", iso(now + H));
        expectRetained(o, s);
        releaseOk(o, s);
      });
    });
  } finally {
    db.sqlite.close();
  }
}, 30_000);
test("sender-timeout-after-commit-replays-identical-bytes", async () => {
  const db = freshDb();
  try {
    await clocked(async () => {
      await withConsent(async (_s, o) => {
        file(o, start, 1);
        const now = start + dayMs;
        const first = await ready(o, now);
        const input = { body: first.frozen.body, ...receiptOf(first) };
        const lost = await workerPost(db, now, { dropFirst: true }).post(input);
        expect(lost.kind).toBe("retryable");
        expect(counts(db)).toEqual({ batches: 1, rows: 1 });
        recordOk(o, first, lost, now, 0);
        expectNext(o, 1, "network_error", iso(now + H));
        releaseOk(o, first);
        const later = now + 2 * H;
        setClock(later);
        const second = await ready(o, later);
        expect(second.frozen).toEqual(first.frozen);
        const ack = await workerPost(db, later).post(input);
        expect(ack.kind).toBe("acknowledged");
        recordOk(o, second, ack, later);
        expect(frozenOf(o)).toBeUndefined();
        expect(pendingDays(o)).toEqual([]);
        expectNext(o, 2, "acknowledged", null);
        expect(acknowledgedCount(o)).toBe(1);
        releaseOk(o, second);
        const revision = senderOf(o)?.revision;
        expect(recordOutcome(o, second, ack, { now: later })).toBe(false);
        expect(senderOf(o)?.revision).toBe(revision);
        expect(counts(db)).toEqual({ batches: 1, rows: 1 });
      });
    });
  } finally {
    db.sqlite.close();
  }
}, 30_000);
test("sender_crash_after_server_commit_replays_frozen_bytes", async () => {
  await clocked(async () => {
    await withConsent(async (_s, o, device) => {
      file(o, start, 1);
      const now = start + dayMs;
      const dbPath = join(device, "..", "crash-remote.sqlite");
      openFileD1(dbPath, [ingestMigration, usageMigration]).sqlite.close();
      const release = join(device, "..", "release-crash");
      const kid = spawnFixture(["crash", device, dbPath, String(now), release]);
      const db = openFileD1(dbPath);
      try {
        await outputText(kid, '"committed":true');
        const printed = firstJson(kid.output());
        expectNext(o, 1, "dispatched", iso(now + H));
        expect(frozenOf(o)?.value).toMatchObject({
          day: printed.day,
          body: printed.body,
          digest: printed.digest,
        });
        const generation = leaseOf(o)?.generation;
        kid.child.kill("SIGKILL");
        await kid.done;
        const later = now + 2 * H;
        setClock(later);
        const s = await ready(o, later);
        expect(s.frozen).toMatchObject({
          day: printed.day,
          body: printed.body,
          digest: printed.digest,
        });
        expect(s.lease.generation).not.toBe(generation);
        const outcome = await workerPost(db, later).post({
          body: s.frozen.body,
          ...receiptOf(s),
        });
        expect(outcome.kind).toBe("acknowledged");
        recordOk(o, s, outcome, later);
        expect(frozenOf(o)).toBeUndefined();
        expect(pendingDays(o)).toEqual([]);
        expect(counts(db)).toEqual({ batches: 1, rows: 1 });
        expect(acknowledgedCount(o)).toBe(1);
        releaseOk(o, s);
      } finally {
        writeFileSync(release, "go");
        kid.child.kill();
        await kid.done;
        db.sqlite.close();
      }
    });
  });
}, 30_000);
test("acknowledgement_and_drop_cannot_refreeze_a_completed_day", async () => {
  await clocked(async () => {
    await withConsent(async (_s, o) => {
      file(o, start, 1);
      file(o, start + dayMs, 2);
      const now = start + 2 * dayMs;
      const s = await ready(o, now);
      expect(s.frozen.day).toBe(startDay);
      file(o, now, 3);
      expect(pendingDays(o)).toEqual([startDay, startDay + 1, startDay + 2]);
      const policyRevision = o.get(NS, "policy")!.revision;
      const preAck = senderOf(o)!.revision;
      expect(acknowledge(o, s, receiptOf(s))).toBe(true);
      expect(pendingDays(o)).toEqual([startDay + 1, startDay + 2]);
      expect(frozenOf(o)).toBeUndefined();
      expect(senderValue(o).day).toBe(startDay);
      expectNext(o, 1, "acknowledged", null);
      expect(
        releaseSendSession(o, s, { policyRevision, senderRevision: preAck }),
      ).toBe(false);
      expect(leaseOf(o)?.releasedAt).toBeUndefined();
      releaseOk(o, s);
      const revision = senderOf(o)?.revision;
      expect(acknowledge(o, s, receiptOf(s))).toBe(false);
      expect(recordOutcome(o, s, ackOutcome(s), { now })).toBe(false);
      expect(senderOf(o)?.revision).toBe(revision);
      const next = await ready(o, now);
      expect(next.frozen.day).toBe(startDay + 1);
      const before = snapshotOf(o);
      expect(recordOutcome(o, s, { kind: "retryable" }, { now })).toBe(false);
      expect(reserveAttempt(o, s, now)).toBe(false);
      expect(releaseSendSession(o, s)).toBe(false);
      expect(snapshotOf(o)).toBe(before);
      releaseOk(o, next);
    });
    await withConsent(async (_s, o) => {
      file(o, start, 1);
      const now = start + dayMs;
      const s = await ready(o, now);
      recordOk(o, s, { kind: "invalid_batch" }, now);
      expectDropped(o, "invalid_batch");
      releaseOk(o, s);
      expect(await send(o, now)).toBeUndefined();
      expect(frozenOf(o)).toBeUndefined();
      file(o, now, 2);
      const next = await ready(o, start + 2 * dayMs);
      expect(next.frozen.day).toBe(startDay + 1);
      expect(pendingDays(o)).toEqual([startDay + 1]);
      releaseOk(o, next);
    });
  });
}, 30_000);
test("stale_completion_cannot_mutate_new_epoch", async () => {
  await clocked(async () => {
    await withConsent(async (state, o, device) => {
      file(o, start, 1);
      const now = start + dayMs;
      const stale = await ready(o, now);
      await toggle(state, device, "off");
      await toggle(state, device, "on");
      file(o, start, 2);
      setClock(now);
      const current = await ready(o, now);
      expect(current.frozen.digest).not.toBe(stale.frozen.digest);
      const before = snapshotOf(o);
      expect(recordOutcome(o, stale, ackOutcome(stale), { now })).toBe(false);
      expect(recordOutcome(o, stale, { kind: "retryable" }, { now })).toBe(
        false,
      );
      expect(reserveAttempt(o, stale, now)).toBe(false);
      expect(acknowledge(o, stale, receiptOf(stale))).toBe(false);
      expect(releaseSendSession(o, stale)).toBe(false);
      expect(snapshotOf(o)).toBe(before);
      releaseOk(o, current);
    });
  });
}, 30_000);
