import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ConformanceReport } from "@vercel/board/conformance";
import {
  assertBoardConformance,
  compareBoardReport,
  type ExpectedCheck,
} from "./conformance.ts";
import inventory from "./conformance-expect.json" with { type: "json" };

const discovery = {
  group: "core",
  name: "says in its discovery where it is",
  status: "passed",
} as const;
const schedule = {
  group: "schedules",
  name: "schedules a reply, lists it, and cancels it",
  status: "skipped",
  detail: "not kept here: No scheduler.",
} as const;
const expected: ExpectedCheck[] = [discovery, schedule];
const fixture: ConformanceReport = {
  url: "http://127.0.0.1:8080",
  ok: true,
  checks: expected,
};
const rows = expected.map(({ group, name }) => `${group}: ${name}`);
const failed = {
  ...schedule,
  status: "failed",
  detail: "Missing scheduler.",
} as const;
const staged: ExpectedCheck[] = [{ ...failed, untilPr: 3 }, discovery];

function compare(
  checks: ConformanceReport["checks"],
  plan = expected,
  milestone = 2,
  ok = true,
) {
  compareBoardReport({ ...fixture, ok, checks }, plan, rows, milestone);
}

test("requires the exact pinned Board 0.57.0 inventory", () => {
  expect(new Set(inventory).size).toBe(92);
  const hash = createHash("sha256").update(
    JSON.stringify([...inventory].sort()),
  );
  expect(hash.digest("hex")).toBe(
    "c494a9d70999c442df805c604728e90f0f694f3417b88a17b8f933d3c864c8dd",
  );
  expect(() => assertBoardConformance(fixture, expected, 2)).toThrow();
}, 1000);

test("compares statuses independently of report.ok and order", () => {
  compare([schedule, discovery]);
  compare([failed, discovery], staged, 2, false);
}, 1000);

for (const [name, checks] of Object.entries({
  missing: [discovery],
  unlisted: [...expected, { ...schedule, name: "Unlisted check." }],
  duplicate: [discovery, discovery],
  "changed status": [discovery, { ...schedule, status: "passed" }],
  "changed detail": [
    discovery,
    { ...schedule, detail: "Different skip reason." },
  ],
  "missing detail": [
    discovery,
    { group: schedule.group, name: schedule.name, status: "skipped" },
  ],
} satisfies Record<string, ConformanceReport["checks"]>)) {
  test(
    `rejects report fixtures with ${name}`,
    () => expect(() => compare(checks)).toThrow(),
    1000,
  );
}

test("rejects unlisted, expired and changed planned failures", () => {
  const checks = [failed, discovery];
  const unlisted = { ...failed, name: "Unlisted failure." };
  expect(() => compare([...checks, unlisted], staged, 2, false)).toThrow(
    /Unlisted failure/,
  );
  expect(() => compare(checks, staged, 3)).toThrow(/milestone/);
  expect(() =>
    compare([{ ...failed, detail: "Changed failure." }, discovery], staged),
  ).toThrow(/Changed failure/);
}, 1000);
