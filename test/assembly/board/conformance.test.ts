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
