import { expect, test } from "bun:test";
import {
  formatSummaryTable,
  summarizeRunnerComparison,
  type ApiJob,
} from "../../tools/ci/runner-comparison.ts";

const iso = (s: number) =>
  new Date(Date.UTC(2027, 0, 1, 0, 0, s)).toISOString();
const job = (
  name: string,
  a: number,
  b: number,
  s: number,
  c = "success",
): ApiJob => ({
  name,
  conclusion: c,
  created_at: iso(0),
  started_at: iso(a),
  completed_at: iso(b),
  steps: [
    { name: "Checkout", started_at: iso(a), completed_at: iso(a + 5) },
    { name: "Install", started_at: iso(a + 5), completed_at: iso(s) },
    { name: "Work", started_at: iso(s), completed_at: iso(b) },
  ],
});

test("summarizes medians, ranges and unstarted jobs", () => {
  const rows = summarizeRunnerComparison({
    total_count: 5,
    jobs: [
      job("cmp-lint / ubuntu-latest / #1", 10, 70, 30),
      job("cmp-lint / ubuntu-latest / #2", 20, 100, 48, "failure"),
      job("cmp-lint / ubuntu-latest / #3", 14, 84, 40),
      {
        name: "cmp-lint / ubuntu-slim / #1",
        conclusion: null,
        created_at: iso(0),
        started_at: null,
        completed_at: null,
      },
      {
        name: "Comparison summary",
        conclusion: null,
        created_at: iso(100),
        started_at: iso(101),
        completed_at: null,
      },
    ],
  });
  expect(rows[0]).toEqual({
    runner: "ubuntu-latest",
    job: "lint",
    repeats: 3,
    passed: 2,
    failed: 1,
    unstarted: 0,
    wait: { median: 14, min: 10, max: 20 },
    run: { median: 70, min: 60, max: 80 },
    setup: { median: 26, min: 20, max: 28 },
    test: { median: 44, min: 40, max: 52 },
  });
  expect(rows[1]).toMatchObject({
    runner: "ubuntu-slim",
    unstarted: 1,
    wait: null,
    run: null,
  });
  const table = formatSummaryTable(rows);
  expect(table).toContain("14.0 (10.0–20.0)");
  expect(table).toContain(
    "| ubuntu-slim | lint | 1 | n/a | n/a | n/a | n/a | 1 unstarted |",
  );
}, 1_000);
