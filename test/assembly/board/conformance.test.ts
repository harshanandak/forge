import { expect, test } from "bun:test";
import type { ConformanceReport } from "@vercel/board/conformance";
import {
  assertBoardConformance,
  compareBoardReport,
  type ExpectedCheck,
} from "./conformance.ts";
import inventory from "./conformance.rows.json" with { type: "json" };

const expected: ExpectedCheck[] = [
  {
    group: "core",
    name: "says in its discovery where it is",
    status: "passed",
  },
  {
    group: "schedules",
    name: "schedules a reply, lists it, and cancels it",
    status: "skipped",
    detail: "not kept here: No scheduler.",
  },
];
const fixture: ConformanceReport = {
  url: "http://127.0.0.1:8080",
  ok: true,
  checks: expected,
};
const rows = expected.map(({ group, name }) => `${group}: ${name}`);
const [discovery, schedule] = expected as [ExpectedCheck, ExpectedCheck];

test("requires the full pinned 92-row inventory", () => {
  expect(new Set(inventory).size).toBe(92);
  expect(() => assertBoardConformance(fixture, expected)).toThrow();
}, 1000);

test("accepts an exact report-shaped fixture irrespective of row order", () => {
  compareBoardReport(
    { ...fixture, checks: [schedule, discovery] },
    expected,
    rows,
  );
}, 1000);

for (const [name, checks] of Object.entries({
  missing: [discovery],
  unlisted: [...expected, { ...schedule, name: "Unlisted check." }],
  duplicate: [discovery, discovery],
  "changed status": [
    discovery,
    { group: schedule.group, name: schedule.name, status: "passed" },
  ],
  "changed detail": [
    discovery,
    { ...schedule, detail: "Different skip reason." },
  ],
  "missing detail": [
    discovery,
    { group: schedule.group, name: schedule.name, status: "skipped" },
  ],
} satisfies Record<string, ConformanceReport["checks"]>)) {
  test(`rejects report fixtures with ${name}`, () => {
    expect(() =>
      compareBoardReport({ ...fixture, checks }, expected, rows),
    ).toThrow();
  }, 1000);
}

const failed = {
  ...schedule,
  status: "failed",
  detail: "Missing scheduler.",
} as const;
const staged = [{ ...failed, untilPr: 3 }, discovery];

test("accepts an exact failure staged for a later PR independently of report.ok", () => {
  compareBoardReport(
    { ...fixture, ok: false, checks: [failed, discovery] },
    staged as ExpectedCheck[],
    rows,
    2,
  );
}, 1000);

test("rejects an unlisted failure even alongside an expected failure", () => {
  expect(() =>
    compareBoardReport(
      {
        ...fixture,
        ok: false,
        checks: [failed, discovery, { ...failed, name: "Unlisted failure." }],
      },
      staged as ExpectedCheck[],
      rows,
      2,
    ),
  ).toThrow(/Unlisted failure/);
}, 1000);

test("rejects a planned failure after its milestone or with changed detail", () => {
  expect(() =>
    compareBoardReport(
      { ...fixture, checks: [failed, discovery] },
      staged as ExpectedCheck[],
      rows,
      3,
    ),
  ).toThrow(/milestone/);
  expect(() =>
    compareBoardReport(
      {
        ...fixture,
        checks: [{ ...failed, detail: "Changed failure." }, discovery],
      },
      staged as ExpectedCheck[],
      rows,
      2,
    ),
  ).toThrow(/Changed failure/);
}, 1000);
