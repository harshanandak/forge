import { expect, setDefaultTimeout, test } from "bun:test";
import {
  PREFLIGHT_MAX_BYTES,
  PREFLIGHT_MAX_NOTES,
  PREFLIGHT_MAX_PRIORITIES,
  PREFLIGHT_UNTRUSTED_BANNER,
  packProjectPreflight,
} from "../../../src/blocks/work/project-preflight.ts";
import type {
  PreflightDecisionInput,
  PreflightNoteInput,
  PreflightPriorityInput,
  PreflightStateInput,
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
      { id: "drift-1", path: "docs/adr/001.md", reason: "missing rev link" },
    ],
    mandatoryRules: ["Never expose secrets.", "Never bypass hooks."],
    ...overrides,
  };
}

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
  expect(first.packet.pack).toContain(PREFLIGHT_UNTRUSTED_BANNER);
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

test("refuses torn or wrong-scope snapshot with nothing packed", () => {
  const torn = packProjectPreflight(
    baseState({
      decisions: [
        decision({ id: "D-001", incarnation: "inc-1" }),
        decision({ id: "D-002", incarnation: "inc-2" }),
      ],
    }),
  );
  expect(torn.ok).toBe(false);
  if (!torn.ok) expect(torn.refusal.code).toBe("TORN_SNAPSHOT");

  const foreign = packProjectPreflight(
    baseState({
      decisions: [
        decision({ id: "D-001", project: "forge" }),
        decision({ id: "D-002", project: "other-project" }),
      ],
    }),
  );
  expect(foreign.ok).toBe(false);
  if (!foreign.ok) expect(foreign.refusal.code).toBe("WRONG_SCOPE");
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

test("reserves byte budget for reorient marker when active decisions fill the cap", () => {
  const maxBytes = 512;
  const encoder = new TextEncoder();
  const fillerDecisions = [
    decision({ id: "D-001", revision: 1, title: "a".repeat(120) }),
    decision({ id: "D-002", revision: 1, title: "b".repeat(120) }),
  ];
  const withoutReorient = packProjectPreflight(
    baseState({
      decisions: fillerDecisions,
      notes: [],
      priorities: [],
      doc_drift: [],
      mandatoryRules: [],
      maxBytes,
    }),
  );
  expect(withoutReorient.ok).toBe(true);
  if (!withoutReorient.ok) return;

  const tightCap = encoder.encode(withoutReorient.packet.pack).length;
  const withReorient = packProjectPreflight(
    baseState({
      decisions: fillerDecisions,
      notes: [],
      priorities: [],
      doc_drift: [],
      mandatoryRules: [],
      priorRev: `sha256:${"0".repeat(64)}`,
      history: [],
      maxBytes: tightCap,
    }),
  );
  expect(withReorient.ok).toBe(true);
  if (!withReorient.ok) return;

  expect(withReorient.packet.reorient).toBe(true);
  expect(withReorient.packet.pack).toContain("- reorient: true");
  expect(encoder.encode(withReorient.packet.pack).length).toBeLessThanOrEqual(
    tightCap,
  );
  expect(
    withReorient.packet.omissions.some(
      (item) => item.section === "decisions" && item.reason === "byte_cap",
    ),
  ).toBe(true);
});

test("refuses BUDGET_TOO_SMALL when header and mandatory rules exceed maxBytes", () => {
  const result = packProjectPreflight(
    baseState({
      decisions: [],
      notes: [],
      priorities: [],
      doc_drift: [],
      mandatoryRules: ["R".repeat(PREFLIGHT_MAX_BYTES)],
    }),
  );
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.refusal.code).toBe("BUDGET_TOO_SMALL");
  }
});
