import { expect, setDefaultTimeout, test } from "bun:test";
import {
  PREFLIGHT_MAX_BYTES,
  PREFLIGHT_MAX_DELTA_HISTORY,
  PREFLIGHT_MAX_NOTES,
  PREFLIGHT_MAX_PRIORITIES,
  PREFLIGHT_UNTRUSTED_BANNER,
  computeSnapshotRev,
  packProjectPreflight,
  type PreflightDecisionInput,
  type PreflightHistoryEntry,
  type PreflightNoteInput,
  type PreflightPriorityInput,
  type PreflightStateInput,
} from "../../../src/blocks/work/project-preflight.ts";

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

function note(
  overrides: Partial<PreflightNoteInput> & Pick<PreflightNoteInput, "id">,
): PreflightNoteInput {
  return {
    text: `Note text for ${overrides.id}`,
    source: `project/forge/${overrides.id}`,
    updatedAt: "2026-12-20T10:00:00.000Z",
    visible: true,
    project: "forge",
    visibility: "project",
    ...overrides,
  };
}

function priority(
  overrides: Partial<PreflightPriorityInput> &
    Pick<PreflightPriorityInput, "id">,
): PreflightPriorityInput {
  return {
    title: `Priority ${overrides.id}`,
    status: "open",
    priority: 1,
    updatedAt: "2026-12-20T10:00:00.000Z",
    project: "forge",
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
    notes: [
      note({ id: "note-1", updatedAt: "2026-12-18T00:00:00.000Z" }),
      note({ id: "note-2", updatedAt: "2026-12-20T00:00:00.000Z" }),
      note({ id: "note-3", updatedAt: "2026-12-19T00:00:00.000Z" }),
      note({ id: "note-4", updatedAt: "2026-12-17T00:00:00.000Z" }),
    ],
    priorities: [
      priority({
        id: "forge-10",
        priority: 2,
        updatedAt: "2026-12-20T00:00:00.000Z",
      }),
      priority({
        id: "forge-2",
        priority: 1,
        updatedAt: "2026-12-19T00:00:00.000Z",
      }),
      priority({
        id: "forge-3",
        priority: 1,
        updatedAt: "2026-12-20T00:00:00.000Z",
      }),
      priority({
        id: "forge-1",
        priority: 1,
        updatedAt: "2026-12-20T00:00:00.000Z",
      }),
      priority({
        id: "forge-9",
        priority: 0,
        status: "closed",
        updatedAt: "2026-12-21T00:00:00.000Z",
      }),
    ],
    doc_drift: [
      {
        id: "drift-1",
        path: "docs/adr/001.md",
        reason: "missing revision link",
      },
    ],
    mandatoryRules: ["Never expose secrets.", "Never bypass hooks."],
    ...overrides,
  };
}

test("adopting a decision advances snapshot_rev while preserving packet shape", () => {
  const before = packProjectPreflight(baseState());
  expect(before.ok).toBe(true);
  if (!before.ok) return;

  const after = packProjectPreflight(
    baseState({
      decisions: [
        ...baseState().decisions,
        decision({ id: "D-003", revision: 1, title: "Bounded preflight" }),
      ],
    }),
  );
  expect(after.ok).toBe(true);
  if (!after.ok) return;

  expect(after.packet.snapshot_rev).not.toBe(before.packet.snapshot_rev);
  expect(after.packet.snapshot_rev.startsWith("sha256:")).toBe(true);
  expect(after.packet.decisions.map((item) => item.id)).toEqual([
    "D-001",
    "D-002",
    "D-003",
  ]);
  expect(after.packet.reorient).toBe(false);
  expect(after.packet.pack).toContain(PREFLIGHT_UNTRUSTED_BANNER);
});

test("superseding a decision advances snapshot_rev and reports retired and added delta summaries", () => {
  const initialDecisions = [
    decision({ id: "D-001", revision: 1, title: "Old transport" }),
    decision({ id: "D-002", revision: 1, title: "Keep receipts" }),
  ];
  const initialRev = computeSnapshotRev("inc-1", "project", initialDecisions);
  const history: PreflightHistoryEntry[] = [
    { rev: initialRev, decisions: initialDecisions },
  ];

  const superseded = packProjectPreflight(
    baseState({
      decisions: [
        decision({
          id: "D-001",
          revision: 2,
          status: "superseded",
          title: "Old transport",
        }),
        decision({ id: "D-002", revision: 1, title: "Keep receipts" }),
        decision({ id: "D-003", revision: 1, title: "New transport" }),
      ],
      priorRev: initialRev,
      history,
    }),
  );

  expect(superseded.ok).toBe(true);
  if (!superseded.ok) return;

  expect(superseded.packet.snapshot_rev).not.toBe(initialRev);
  expect(superseded.packet.reorient).toBe(false);
  expect(superseded.packet.decisions.map((item) => item.id)).toEqual([
    "D-002",
    "D-003",
  ]);
  expect(superseded.packet.delta?.fromRev).toBe(initialRev);
  expect(superseded.packet.delta?.retired.map((item) => item.id)).toEqual([
    "D-001",
  ]);
  expect(superseded.packet.delta?.added.map((item) => item.id)).toEqual([
    "D-003",
  ]);
  expect(superseded.packet.delta?.changed).toEqual([]);
  expect(superseded.packet.delta?.added[0]?.title.kind).toBe("untrusted");
});

test("unrelated issue and memory note edits leave snapshot_rev identical", () => {
  const first = packProjectPreflight(baseState());
  const second = packProjectPreflight(
    baseState({
      notes: [
        note({
          id: "note-99",
          text: "Brand new note",
          updatedAt: "2026-12-21T12:00:00.000Z",
        }),
      ],
      priorities: [
        priority({
          id: "forge-500",
          priority: 0,
          title: "Urgent task",
          updatedAt: "2026-12-21T12:00:00.000Z",
        }),
      ],
      doc_drift: [],
    }),
  );

  expect(first.ok).toBe(true);
  expect(second.ok).toBe(true);
  if (!first.ok || !second.ok) return;

  expect(second.packet.snapshot_rev).toBe(first.packet.snapshot_rev);
});

test("shuffled input order produces byte-identical packets and enforces top-3 ordering", () => {
  const state = baseState();
  const shuffled = packProjectPreflight({
    ...state,
    decisions: [...state.decisions].reverse(),
    notes: [...state.notes].reverse(),
    priorities: [...state.priorities].reverse(),
    doc_drift: [...state.doc_drift].reverse(),
  });
  const ordered = packProjectPreflight(state);

  expect(ordered.ok).toBe(true);
  expect(shuffled.ok).toBe(true);
  if (!ordered.ok || !shuffled.ok) return;

  expect(JSON.stringify(shuffled.packet)).toBe(JSON.stringify(ordered.packet));
  expect(ordered.packet.notes).toHaveLength(PREFLIGHT_MAX_NOTES);
  expect(ordered.packet.notes.map((item) => item.id)).toEqual([
    "note-2",
    "note-3",
    "note-1",
  ]);
  expect(ordered.packet.priorities).toHaveLength(PREFLIGHT_MAX_PRIORITIES);
  expect(ordered.packet.priorities.map((item) => item.id)).toEqual([
    "forge-1",
    "forge-3",
    "forge-2",
  ]);
  expect(ordered.packet.notes[0]?.text.kind).toBe("untrusted");
  expect(ordered.packet.priorities[0]?.title.kind).toBe("untrusted");
  expect(ordered.packet.decisions[0]?.title.kind).toBe("untrusted");
});

test("refuses torn snapshot with mismatched incarnation or visibility", () => {
  const mixedIncarnation = packProjectPreflight(
    baseState({
      decisions: [
        decision({ id: "D-001", incarnation: "inc-1" }),
        decision({ id: "D-002", incarnation: "inc-2" }),
      ],
    }),
  );
  expect(mixedIncarnation.ok).toBe(false);
  if (!mixedIncarnation.ok) {
    expect(mixedIncarnation.refusal.code).toBe("TORN_SNAPSHOT");
  }

  const mixedVisibility = packProjectPreflight(
    baseState({
      decisions: [
        decision({ id: "D-001", visibility: "project" }),
        decision({ id: "D-002", visibility: "device" }),
      ],
    }),
  );
  expect(mixedVisibility.ok).toBe(false);
  if (!mixedVisibility.ok) {
    expect(mixedVisibility.refusal.code).toBe("TORN_SNAPSHOT");
  }
});

test("refuses wrong scope when a decision belongs to another project", () => {
  const foreign = packProjectPreflight(
    baseState({
      decisions: [
        decision({ id: "D-001", project: "forge" }),
        decision({ id: "D-002", project: "other-project" }),
      ],
    }),
  );
  expect(foreign.ok).toBe(false);
  if (!foreign.ok) {
    expect(foreign.refusal.code).toBe("WRONG_SCOPE");
  }
});

test("reports omissions under UTF-8 byte caps without truncating mandatory rules", () => {
  const rules = [
    "MANDATORY_RULE_ALPHA: never expose secrets in logs or commits.",
    "MANDATORY_RULE_OMEGA: never bypass verification hooks.",
  ];
  const oversize = "é".repeat(1500);
  const result = packProjectPreflight(
    baseState({
      mandatoryRules: rules,
      notes: [
        note({
          id: "note-1",
          text: oversize,
          updatedAt: "2026-12-20T00:00:00.000Z",
        }),
        note({
          id: "note-2",
          text: oversize,
          updatedAt: "2026-12-19T00:00:00.000Z",
        }),
      ],
      priorities: [priority({ id: "forge-1", title: oversize, priority: 0 })],
      maxBytes: 1024,
    }),
  );

  expect(PREFLIGHT_MAX_BYTES).toBeGreaterThanOrEqual(1024);
  expect(result.ok).toBe(true);
  if (!result.ok) return;

  for (const rule of rules) {
    expect(result.packet.mandatoryRules).toContain(rule);
    expect(result.packet.pack).toContain(rule);
  }
  expect(
    result.packet.omissions.some((item) => item.reason === "byte_cap"),
  ).toBe(true);
  expect(
    new TextEncoder().encode(result.packet.pack).length,
  ).toBeLessThanOrEqual(1024);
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
  const result = packProjectPreflight(
    baseState({
      decisions: [decision({ id: "D-001", revision: 99, title: "Current" })],
      priorRev: evictedRev,
      history,
    }),
  );

  expect(result.ok).toBe(true);
  if (!result.ok) return;

  expect(result.packet.reorient).toBe(true);
  expect(result.packet.delta).toBeUndefined();
});
