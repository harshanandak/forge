import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { version } from "../../../src/version.ts";
import { readDeviceReport, reportFixture } from "./fixtures.ts";

const namespace = "~builtin/forge-report-v1";
const summary = "Show a short confirmation";
const fingerprint =
  "fp1:" +
  createHash("sha256")
    .update(JSON.stringify(["fp1", "unknown", "unknown", "bug", summary]))
    .digest("hex");

test("default built-in report files the exact protected device row", async () => {
  using f = reportFixture();
  f.configure({});
  const config = readFileSync(f.config);
  const before = new Date().toISOString();
  await f.withAssembly(async ({ assembly, cli }) => {
    const reply = await cli(["report", "create", summary]);
    expect(reply.envelope, "default report.create succeeds").toMatchObject({
      ok: true,
      op: "report.create",
      result: { fingerprint, count: 1, promotion: "unpromoted" },
    });
    expect(
      assembly.catalog.list().find(({ op }) => op === "report.create"),
    ).toMatchObject({
      blockId: "forge/report",
      declaredOp: "report.create",
      builtin: true,
    });
  });
  const after = new Date().toISOString();
  const { row, rows, events } = await readDeviceReport(
    f.device,
    namespace,
    fingerprint,
  );
  const times = row?.value as
    { firstSeen: string; lastSeen: string } | undefined;
  expect(times?.firstSeen).toBeDefined();
  expect(times!.firstSeen >= before && times!.firstSeen <= after).toBe(true);
  expect(row).toMatchObject({ namespace, key: fingerprint, revision: 1 });
  expect(row?.value).toEqual({
    v: 1,
    fingerprintVersion: "fp1",
    fingerprint,
    kind: "bug",
    op: "unknown",
    code: "unknown",
    summary,
    context: { forgeVersion: version, os: process.platform, harness: "cli" },
    count: 1,
    firstSeen: times?.firstSeen,
    lastSeen: times?.firstSeen,
  });
  expect(rows).toHaveLength(1);
  expect(events).toMatchObject([
    { key: fingerprint, revision: 1, data: row?.value },
  ]);
  expect(readFileSync(f.config)).toEqual(config);
  expect(existsSync(join(f.root, ".forge/state.sqlite"))).toBe(false);
}, 30_000);
