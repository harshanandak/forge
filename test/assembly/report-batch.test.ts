import { expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { decodeFieldReportBatch } from "../../field-reports/src/contract.ts";
import {
  buildFrozenCandidate,
  parseFrozenBatch,
  validateFrozenBatch,
} from "../../src/assembly/report-batch.ts";
import { parseSenderRecord } from "../../src/assembly/report-delivery-state.ts";
import { sharingTimestamp } from "../../src/assembly/report-sharing.ts";
setDefaultTimeout(30_000);
const dayMs = 86_400_000;
const start = Date.UTC(2026, 11, 1) + 12 * 3_600_000;
const startDay = Math.floor(start / dayMs);
const install = { secret: "A".repeat(43), epoch: 1, startDay };
const midnight = sharingTimestamp(startDay);
const sha = (body: string) => createHash("sha256").update(body).digest("hex");
const row = {
  fingerprint: "fp1:" + "0".repeat(63) + "1",
  kind: "bug" as const,
  count: 1,
  firstSeen: midnight,
  lastSeen: midnight,
  forgeVersion: "0.0.12",
  os: "linux",
  harness: "cli",
  op: "unknown" as const,
  code: "unknown" as const,
};
test("frozen_batch_shape_is_exact_and_sized", async () => {
  const c = await buildFrozenCandidate(
    install,
    { day: startDay, rows: [Object.assign({ kind: row.kind }, row)] },
    start + dayMs,
  );
  expect(c).toBeDefined();
  expect(parseFrozenBatch(c)).toEqual(c);
  const badShapes = [
    { ...c, secret: "x" },
    { ...c, unexpected: null },
    { ...c, version: 2 },
    { ...c, body: "x".repeat(48 * 1024 + 1) },
    { ...c, day: startDay + 0.5 },
  ];
  for (const bad of badShapes) expect(parseFrozenBatch(bad)).toBeUndefined();
  expect(await validateFrozenBatch(c, start + dayMs)).toEqual(c);
  const changed = c!.body.replace("{", "{ ");
  const badBodies = [
    { ...c, digest: "0".repeat(64) },
    { ...c, body: changed },
    { ...c, body: changed, digest: sha(changed) },
  ];
  for (const bad of badBodies)
    expect(await validateFrozenBatch(bad, start + dayMs)).toBeUndefined();
  expect(await validateFrozenBatch(c, start)).toBeUndefined();
  const decoded = await decodeFieldReportBatch(
    new TextEncoder().encode(c!.body),
    start + dayMs,
  );
  expect(decoded.body).toBe(c!.body);
  expect(decoded.digest).toBe(sha(c!.body));
  expect(
    await buildFrozenCandidate(
      install,
      { day: startDay, rows: [{ ...row, line: "x" }] as never[] },
      start + dayMs,
    ),
  ).toBeUndefined();
  expect(
    await buildFrozenCandidate(
      install,
      { day: startDay, rows: [] },
      start + dayMs,
    ),
  ).toBeUndefined();
});
test("usage_counts_ride_the_frozen_candidate_exactly", async () => {
  const day = sharingTimestamp(startDay).slice(0, 10);
  const entry = {
    day: startDay,
    rows: [Object.assign({ kind: row.kind }, row)],
    usage: { day, opCounts: { other: 1, "issue.list": 2 } },
  };
  const c = await buildFrozenCandidate(install, entry, start + dayMs);
  expect(c).toBeDefined();
  expect(await validateFrozenBatch(c, start + dayMs)).toEqual(c);
  const decoded = await decodeFieldReportBatch(
    new TextEncoder().encode(c!.body),
    start + dayMs,
  );
  expect(decoded.batch.usage).toEqual({
    day,
    opCounts: { "issue.list": 2, other: 1 },
  });
  expect(c!.body).toContain(
    `"usage":{"day":"${day}","opCounts":{"issue.list":2,"other":1}}`,
  );
  const badUsages = [
    { day: "2026-12-02", opCounts: { other: 1 } },
    { day, opCounts: { "Issue List": 1 } },
    { day, opCounts: { "a/b": 1 } },
    { day, opCounts: {} },
    { day, opCounts: { other: 100_001 } },
    { day, opCounts: { other: -1 } },
    { day, opCounts: { other: 1.5 } },
    { day, opCounts: { other: 1 }, secret: "synthetic input" },
  ];
  for (const usage of badUsages) {
    const bad = { day: startDay, rows: entry.rows, usage };
    expect(
      await buildFrozenCandidate(install, bad, start + dayMs),
    ).toBeUndefined();
  }
});
test("sender_record_shape_carries_no_payload_fields", () => {
  const sender = {
    version: 1 as const,
    epoch: 1,
    day: startDay,
    attempts: 0,
    nextAttemptAt: null,
    code: null,
  };
  expect(parseSenderRecord(sender, 1)).toEqual(sender);
  const bad = [
    { ...sender, body: "x" },
    { ...sender, digest: "0".repeat(64) },
    { ...sender, attempts: 0.5 },
    { ...sender, nextAttemptAt: "not-a-date" },
    { ...sender, epoch: 2 },
    null,
  ];
  for (const value of bad) expect(parseSenderRecord(value, 1)).toBeUndefined();
});
