import { expect, setDefaultTimeout, test } from "bun:test";
import {
  PREFLIGHT_MAX_DELTA_HISTORY,
  activeOrderedDecisions,
  buildPreflightDelta,
  checkPreflightScope,
  computeSnapshotRev,
  type PreflightDecisionInput,
  type PreflightHistoryEntry,
  type PreflightStateInput,
} from "../../../src/blocks/work/project-preflight-rev.ts";

setDefaultTimeout(30_000);

function decision(
  overrides: Partial<PreflightDecisionInput> &
    Pick<PreflightDecisionInput, "id">,
): PreflightDecisionInput {
  return {
    revision: 1,
    status: "adopted",
    title: `Title for ${overrides.id}`,
    summary: `Summary for ${overrides.id}`,
    updatedAt: "2026-12-20T10:00:00.000Z",
    project: "forge",
    incarnation: "inc-1",
    visibility: "project",
    ...overrides,
  };
}

function baseState(
  overrides: Partial<PreflightStateInput> = {},
): PreflightStateInput {
  return {
    project: "forge",
    incarnation: "inc-1",
    visibility: "project",
    decisions: [
      decision({ id: "D-001", revision: 1, title: "Local-first store" }),
      decision({ id: "D-002", revision: 2, title: "Typed refusals" }),
    ],
    notes: [],
    priorities: [],
    doc_drift: [],
    mandatoryRules: [],
    ...overrides,
  };
}

test("adopting a decision advances snapshot_rev and is order-independent", () => {
  const initial = activeOrderedDecisions(baseState().decisions);
  const rev1 = computeSnapshotRev("inc-1", "project", initial);
  const rev1Shuffled = computeSnapshotRev(
    "inc-1",
    "project",
    [...initial].reverse(),
  );
  expect(rev1Shuffled).toBe(rev1);
  expect(rev1.startsWith("sha256:")).toBe(true);

  const after = activeOrderedDecisions([
    ...baseState().decisions,
    decision({ id: "D-003", revision: 1, title: "Bounded preflight" }),
  ]);
  const rev2 = computeSnapshotRev("inc-1", "project", after);
  expect(rev2).not.toBe(rev1);
});

test("superseding a decision advances rev and reports retired and added delta summaries", () => {
  const priorDecisions = [
    decision({ id: "D-001", revision: 1, title: "Old transport" }),
    decision({ id: "D-002", revision: 1, title: "Keep receipts" }),
  ];
  const priorRev = computeSnapshotRev("inc-1", "project", priorDecisions);
  const current = activeOrderedDecisions([
    decision({
      id: "D-001",
      revision: 2,
      status: "superseded",
      title: "Old transport",
    }),
    decision({ id: "D-002", revision: 1, title: "Keep receipts" }),
    decision({ id: "D-003", revision: 1, title: "New transport" }),
  ]);
  const currentRev = computeSnapshotRev("inc-1", "project", current);
  expect(currentRev).not.toBe(priorRev);

  const history: PreflightHistoryEntry[] = [
    { rev: priorRev, decisions: priorDecisions },
  ];
  const result = buildPreflightDelta(current, priorRev, currentRev, history);
  expect(result.reorient).toBe(false);
  expect(result.delta?.fromRev).toBe(priorRev);
  expect(result.delta?.retired.map((d) => d.id)).toEqual(["D-001"]);
  expect(result.delta?.added.map((d) => d.id)).toEqual(["D-003"]);
  expect(result.delta?.changed).toEqual([]);
  expect(result.delta?.added[0]?.title.kind).toBe("untrusted");
});

test("proposed decisions do not advance snapshot_rev", () => {
  const base = activeOrderedDecisions(baseState().decisions);
  const withProposed = activeOrderedDecisions([
    ...baseState().decisions,
    decision({ id: "D-099", status: "proposed" }),
  ]);
  expect(computeSnapshotRev("inc-1", "project", withProposed)).toBe(
    computeSnapshotRev("inc-1", "project", base),
  );
});

test("refuses torn snapshot with mismatched incarnation or visibility", () => {
  const incRefusal = checkPreflightScope(
    baseState({
      decisions: [
        decision({ id: "D-001", incarnation: "inc-1" }),
        decision({ id: "D-002", incarnation: "inc-2" }),
      ],
    }),
  );
  expect(incRefusal?.code).toBe("TORN_SNAPSHOT");

  const visRefusal = checkPreflightScope(
    baseState({
      decisions: [
        decision({ id: "D-001", visibility: "project" }),
        decision({ id: "D-002", visibility: "device" }),
      ],
    }),
  );
  expect(visRefusal?.code).toBe("TORN_SNAPSHOT");
});

test("refuses wrong scope when a decision belongs to another project", () => {
  const refusal = checkPreflightScope(
    baseState({
      decisions: [
        decision({ id: "D-001", project: "forge" }),
        decision({ id: "D-002", project: "other-project" }),
      ],
    }),
  );
  expect(refusal?.code).toBe("WRONG_SCOPE");
});

test("returns reorient true and omits delta when prior revision is outside bounded history", () => {
  const history: PreflightHistoryEntry[] = Array.from(
    { length: PREFLIGHT_MAX_DELTA_HISTORY + 2 },
    (_, index) => {
      const decisions = [
        decision({
          id: "D-001",
          revision: index + 1,
          title: `Rev ${index + 1}`,
        }),
      ];
      return {
        rev: computeSnapshotRev("inc-1", "project", decisions),
        decisions,
      };
    },
  );
  const evictedRev = history[0]!.rev;
  const current = [decision({ id: "D-001", revision: 99, title: "Current" })];
  const currentRev = computeSnapshotRev("inc-1", "project", current);
  const result = buildPreflightDelta(current, evictedRev, currentRev, history);
  expect(result.reorient).toBe(true);
  expect(result.delta).toBeUndefined();
});

test("buildPreflightDelta filters raw current decisions to adopted rows", () => {
  const priorDecisions = [
    decision({ id: "D-001", revision: 1, title: "Old rule" }),
  ];
  const priorRev = computeSnapshotRev("inc-1", "project", priorDecisions);
  const rawCurrent = [
    decision({
      id: "D-001",
      revision: 2,
      status: "superseded",
      title: "Old rule",
    }),
    decision({
      id: "D-002",
      revision: 1,
      status: "adopted",
      title: "New rule",
    }),
    decision({ id: "D-099", revision: 1, status: "proposed", title: "Draft" }),
  ];
  const currentRev = computeSnapshotRev(
    "inc-1",
    "project",
    activeOrderedDecisions(rawCurrent),
  );
  const result = buildPreflightDelta(rawCurrent, priorRev, currentRev, [
    { rev: priorRev, decisions: priorDecisions },
  ]);
  expect(result.reorient).toBe(false);
  expect(result.delta?.retired.map((d) => d.id)).toEqual(["D-001"]);
  expect(result.delta?.added.map((d) => d.id)).toEqual(["D-002"]);
  expect(result.delta?.changed).toEqual([]);
});
