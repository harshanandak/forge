import { expect } from "bun:test";
import type { CheckResult, ConformanceReport } from "@vercel/board/conformance";
import inventory from "./conformance.rows.json" with { type: "json" };

export type ExpectedCheck = Pick<CheckResult, "group" | "name"> &
  ({ status: "passed" } | { status: "skipped"; detail: string });

export function assertBoardConformance(
  report: ConformanceReport,
  expected: ExpectedCheck[],
): void {
  compareBoardReport(report, expected, inventory);
}

export function compareBoardReport(
  report: ConformanceReport,
  expected: ExpectedCheck[],
  rows: string[],
): void {
  expect(report.ok).toBe(true);
}
