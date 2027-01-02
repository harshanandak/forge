import { expect, setDefaultTimeout, test } from "bun:test";
import { jobRecord } from "../../tools/ci/ci-record.ts";
import { report, percentile } from "../../tools/ci/ci-report.ts";
import f from "./fixtures/ci-report.json" with { type: "json" };
setDefaultTimeout(1000);
test("record includes new files and attempt without double-counting failure summaries", () => {
  expect(jobRecord(f.log, f.env, f.timings, 60000)).toEqual(f.record);
});
test("dev timing is separate from main on the same head", () => {
  const run = {
    id: 1,
    run_attempt: 1,
    event: "pull_request",
    head_sha: "x",
    conclusion: "success",
    records: [],
    jobs: [
      {
        name: "CI Gate (dev)",
        conclusion: "success",
        runner_name: "runner",
        started_at: "2026-01-01T00:00:00Z",
        completed_at: "2026-01-01T00:01:00Z",
      },
    ],
  };
  expect(
    report([{ ...run, pull_requests: [{ base: { ref: "main" } }] }]),
  ).toContain("(n=0)");
  expect(
    report([{ ...run, pull_requests: [{ base: { ref: "dev" } }] }]),
  ).toContain("(n=1)");
}, 1000);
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
test("slow files rank each path once by its longest observed duration across events", () => {
  const attempts = [2, 4, 1].map((minutes, id) => ({
    id,
    head_sha: String(id),
    run_attempt: 1,
    event: id === 1 ? "pull_request" : "push",
    conclusion: "success",
    jobs: [],
    records: [
      {
        ...f.record,
        run_id: String(id),
        head_sha: String(id),
        run_attempt: 1,
        files: {
          "a.test.ts": { status: "pass", durationMs: minutes * 60000 },
          "b.test.ts": { status: "pass", durationMs: id ? null : 180000 },
        },
      },
    ],
  }));
  expect(report(attempts)).toContain(
    'Slow files (minutes): [["a.test.ts",4],["b.test.ts",3]]',
  );
});
