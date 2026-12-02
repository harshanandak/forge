import { expect } from "bun:test";
import type { CheckResult, ConformanceReport } from "@vercel/board/conformance";
import inventory from "./conformance-expect.json" with { type: "json" };

export type ExpectedCheck = Pick<CheckResult, "group" | "name"> &
  (
    | { status: "passed" }
    | { status: "skipped"; detail: string }
    | { status: "failed"; detail: string; untilPr: number }
  );

export function assertBoardConformance(
  report: ConformanceReport,
  expected: ExpectedCheck[],
  milestone: number,
): void {
  compareBoardReport(report, expected, inventory, milestone);
}

export function compareBoardReport(
  report: ConformanceReport,
  expected: ExpectedCheck[],
  rows: string[],
  milestone: number,
): void {
  const key = ({ group, name }: CheckResult) => `${group}: ${name}`;
  const byKey = (a: CheckResult, b: CheckResult) =>
    key(a).localeCompare(key(b));
  expect(expected.map(key).sort()).toEqual([...rows].sort());
  const verdicts = expected.map((row) => {
    if (row.status !== "failed") return row;
    const { untilPr, ...verdict } = row;
    if (!Number.isInteger(untilPr) || untilPr <= milestone)
      throw new Error(`Expected failure has no later milestone: ${key(row)}`);
    return verdict;
  });
  expect([...report.checks].sort(byKey)).toEqual(verdicts.sort(byKey));
}
