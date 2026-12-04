import { expect, setDefaultTimeout, test } from "bun:test";
import { jobRecord } from "../../tools/ci/ci-record.ts";
import { report, percentile, type Run } from "../../tools/ci/ci-report.ts";
import f from "./fixtures/ci-report.json" with { type: "json" };
setDefaultTimeout(1000);
test("record includes new files and attempt without double-counting failure summaries", () => {
  expect(jobRecord(f.log, f.env, f.timings, 60000)).toEqual(f.record);
});
test("nearest rank percentiles and empty samples", () => {
  expect(percentile([10, 1, 9, 2, 8, 3, 7, 4, 6, 5], 0.5)).toBe(5);
  expect(percentile([10, 1, 9, 2, 8, 3, 7, 4, 6, 5], 0.9)).toBe(9);
  expect(percentile([], 0.9)).toBeUndefined();
});
test.each(f.cases)("$name", ({ attempts, includes }) => {
  const output = report(attempts);
  for (const line of includes) expect(output).toContain(line);
  expect(
    output.split("\n").filter((line) => line.startsWith("Flake ")),
  ).toEqual(includes.filter((line) => line.startsWith("Flake ")));
});

test("reports separate full, additive and affected PR cohorts", () => {
  const gate = "CI Gate";
  const full = [
    "Verify (ubuntu-latest, Node 24, shard 1/2)",
    "Verify (ubuntu-latest, Node 24, tests, shard 2/2)",
  ];
  const affected = [1, 2].map(
    (shard) => `Verify affected (ubuntu-latest, Node 24, shard ${shard}/2)`,
  );
  const sample = (
    id: number,
    names: string[],
    event = "pull_request",
  ): Run => ({
    id,
    event,
    head_sha: String(id),
    run_attempt: 1,
    conclusion: "success",
    records: [],
    jobs: [...names, gate].map((name) => ({
      name,
      conclusion: "success",
      runner_name: "hosted",
      started_at: "2026-12-04T12:00:00Z",
      completed_at: "2026-12-04T12:01:00Z",
    })),
  });
  const output = report([
    sample(1, full),
    sample(2, [...full, ...affected]),
    sample(3, affected),
    sample(4, full, "push"),
    sample(5, affected.slice(0, 1)),
  ]);
  expect(output).toContain("Phase 1 full PRs: 1 measured, p50 wall 1.00 min");
  expect(output).toContain(
    "Additive comparison PRs: 1 measured, p50 wall 1.00 min",
  );
  expect(output).toContain(
    "Phase 2 affected PRs: 1 measured, p50 wall 1.00 min",
  );
});
