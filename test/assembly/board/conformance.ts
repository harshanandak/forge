import { expect } from "bun:test";
import { createHash } from "node:crypto";
import type { CheckResult, ConformanceReport } from "@vercel/board/conformance";
import inventory from "./conformance-expect.json" with { type: "json" };

export type ExpectedCheck = Pick<CheckResult, "group" | "name"> &
  (
    | { status: "passed" }
    | { status: "skipped"; detail: string }
    | { status: "failed"; detail: string; untilPr: number | "unassigned" }
  );

const milestoneRank: Readonly<Record<string, number | "unassigned">> = {
  "3b2b forge-2346": 32,
  "3b3 forge-2347": 33,
  "Board PR 4 (edits and labels)": 40,
  "Board PR 5 (event feed)": 50,
  "Unassigned (identity and access)": "unassigned",
  "Unassigned (grants)": "unassigned",
  "Unassigned (schemas)": "unassigned",
  "Unassigned (watchers)": "unassigned",
  "Unassigned (sync)": "unassigned",
};
type DetailGroups = Readonly<Record<string, readonly number[]>>;
type PinnedOutcomes = {
  skipped: DetailGroups;
  failed: Readonly<Record<string, DetailGroups>>;
};

export function comparePinnedBoardOutcomes(
  report: ConformanceReport,
  outcomes: PinnedOutcomes,
  milestone: number,
) {
  expect(
    createHash("sha256").update(JSON.stringify(inventory)).digest("hex"),
  ).toBe("92d17f0a88d7ce138d791e75fc5bff19eac09f3cdd3b00889fd9b3903dd0ff1e");
  const expected: ExpectedCheck[] = inventory.map((row) => {
    const colon = row.indexOf(": ");
    return {
      group: row.slice(0, colon) as CheckResult["group"],
      name: row.slice(colon + 2),
      status: "passed",
    };
  });
  const apply = (groups: DetailGroups, untilPr?: number | "unassigned") => {
    for (const [detail, indices] of Object.entries(groups)) {
      for (const index of indices) {
        const check = expected[index];
        if (!check || check.status !== "passed")
          throw new Error(`Invalid outcome row: ${index}`);
        expected[index] =
          untilPr === undefined
            ? { ...check, status: "skipped", detail }
            : { ...check, status: "failed", detail, untilPr };
      }
    }
  };
  apply(outcomes.skipped);
  for (const [later, groups] of Object.entries(outcomes.failed)) {
    const untilPr = milestoneRank[later];
    if (untilPr === undefined)
      throw new Error(`Unknown Board milestone: ${later}`);
    apply(groups, untilPr);
  }
  const checks = report.checks.map((check) =>
    check.detail === undefined
      ? check
      : {
          ...check,
          detail: check.detail
            .replace(
              /conformance-nobody-[a-z0-9]+/g,
              "conformance-nobody-<time>",
            )
            .replace(/(conformance-(?:bare-)?)[a-f0-9]{8}/g, "$1<run>"),
        },
  );
  assertBoardConformance({ ...report, checks }, expected, milestone);
}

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
    if (
      untilPr !== "unassigned" &&
      (!Number.isInteger(untilPr) || untilPr <= milestone)
    )
      throw new Error(`Expected failure has no later milestone: ${key(row)}`);
    return verdict;
  });
  expect([...report.checks].sort(byKey)).toEqual(verdicts.sort(byKey));
}
