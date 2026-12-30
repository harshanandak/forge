import { expect, setDefaultTimeout, test } from "bun:test";
import type { SqlDatabase } from "../../src/ports/store.ts";
import {
  activeOrderedDecisions,
  computeSnapshotRev,
} from "../../src/blocks/work/project-preflight-rev.ts";
import { sealedAuthorityValid } from "../../cloud/src/v3-authority.ts";
import {
  decisionEffect,
  decisionNumber,
  decisionOutcomeValid,
  decisionRevision,
  memorySlotValid,
  validateDecisionInput,
  type DecisionValue,
} from "../../src/blocks/memory/hosted-records.ts";
import {
  listV3Decisions,
  showV3Decision,
} from "../../cloud/src/v3-memory-reads.ts";
import { activeDecisionSnapshot } from "../../cloud/src/v3-preflight.ts";
import type { V3Image } from "../../cloud/src/v3-store.ts";

setDefaultTimeout(30_000);

const TIME = Date.parse("2026-12-23T05:00:00.000Z");
const AT = new Date(TIME).toJSON();

const decisionSlot = (
  overrides: Partial<DecisionValue> = {},
): DecisionValue => ({
  id: "ADR-001",
  number: 1,
  title: "Initial choice",
  text: "Use v1 storage",
  status: "adopted",
  proposedAt: AT,
  updatedAt: AT,
  ...overrides,
});

function imageFrom(slots: Map<string, unknown>): V3Image {
  const entries = new Map<string, { readonly value: unknown }>();
  for (const [key, value] of slots) entries.set(key, { value });
  return {
    root: { incarnation: "inc-1" },
    entries: { memory: entries },
    values: new Map(),
  } as unknown as V3Image;
}

const db = {} as unknown as SqlDatabase;

test("persisted decision revision is returned by show, list, and active snapshot", () => {
  const revised = decisionSlot({
    id: "ADR-002",
    number: 2,
    revision: 3,
    title: "Revised choice",
  });
  expect(memorySlotValid("decision-2", revised)).toBe(true);
  expect(sealedAuthorityValid("memory", "decision-2", revised)).toBe(true);
  expect(decisionRevision(revised)).toBe(3);

  const image = imageFrom(new Map([["decision-2", revised]]));
  expect(showV3Decision(db, image, { id: "ADR-002" })).toMatchObject({
    id: "ADR-002",
    revision: 3,
  });
  expect(
    listV3Decisions(db, image, { status: "adopted" }).decisions,
  ).toMatchObject([{ id: "ADR-002", revision: 3 }]);

  const expectedRev = computeSnapshotRev(
    "inc-1",
    "cloud",
    activeOrderedDecisions([
      {
        id: "ADR-002",
        revision: 3,
        status: "adopted",
        title: "Revised choice",
        summary: "Revised choice",
        updatedAt: AT,
      },
    ]),
  );
  expect(activeDecisionSnapshot(db, image, "inc-1").snapshotRev).toBe(
    expectedRev,
  );
}, 30_000);

test("legacy decision without revision reads as revision 1 and keeps snapshot_rev unchanged", () => {
  const effect = decisionEffect({
    title: "Legacy choice",
    text: "Written before revisions",
    number: 1,
    time: TIME,
  });
  const storedSlot = effect.writes[1]!.value as DecisionValue;
  expect("revision" in storedSlot).toBe(false);
  expect(memorySlotValid("decision-1", storedSlot)).toBe(true);

  const legacyAdopted = decisionSlot({ title: "Legacy choice" });
  expect("revision" in legacyAdopted).toBe(false);
  const image = imageFrom(new Map([["decision-1", legacyAdopted]]));
  expect(showV3Decision(db, image, { id: "ADR-001" }).revision).toBe(1);
  expect(listV3Decisions(db, image, {}).decisions[0]?.revision).toBe(1);

  const expectedUnchanged = computeSnapshotRev(
    "inc-1",
    "cloud",
    activeOrderedDecisions([
      {
        id: "ADR-001",
        revision: 1,
        status: "adopted",
        title: "Legacy choice",
        summary: "Legacy choice",
        updatedAt: AT,
      },
    ]),
  );
  expect(activeDecisionSnapshot(db, image, "inc-1").snapshotRev).toBe(
    expectedUnchanged,
  );

  const bumpedImage = imageFrom(
    new Map([["decision-1", { ...legacyAdopted, revision: 2 }]]),
  );
  expect(activeDecisionSnapshot(db, bumpedImage, "inc-1").snapshotRev).not.toBe(
    expectedUnchanged,
  );
}, 30_000);

test("sealed authority and reads refuse invalid decision revisions", () => {
  const badRevisions: readonly unknown[] = [
    0,
    -1,
    1.5,
    "2",
    null,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    2 ** 53,
  ];
  for (const revision of badRevisions) {
    const slot = { ...decisionSlot(), revision };
    expect(memorySlotValid("decision-1", slot)).toBe(false);
    expect(sealedAuthorityValid("memory", "decision-1", slot)).toBe(false);
    expect(decisionOutcomeValid({ ...slot, revision })).toBe(false);
    const image = imageFrom(new Map([["decision-1", slot]]));
    expect(() => showV3Decision(db, image, { id: "ADR-001" })).toThrow();
    expect(() => listV3Decisions(db, image, {})).toThrow();
    expect(() => activeDecisionSnapshot(db, image, "inc-1")).toThrow();
  }
}, 30_000);

test("decision.propose refuses caller-supplied revision and non-1 proposal outcomes", () => {
  expect(
    validateDecisionInput({
      title: "Injected revision",
      text: "Attempt to set revision on propose",
      revision: 2,
    }),
  ).toBeUndefined();
  expect(
    validateDecisionInput({
      title: "Injected revision 1",
      text: "Attempt to set revision on propose",
      revision: 1,
    }),
  ).toBeUndefined();
  const effect = decisionEffect({
    title: "Valid proposal",
    text: "Always revision 1",
    number: 1,
    time: TIME,
  });
  expect(decisionOutcomeValid(effect.result)).toBe(true);
  expect(decisionOutcomeValid({ ...effect.result, revision: 2 })).toBe(false);
  expect(decisionOutcomeValid({ ...effect.result, revision: 5 })).toBe(false);
}, 30_000);

test("shared decisionNumber matches local rules", () => {
  expect(decisionNumber("ADR-001")).toBe(1);
  expect(decisionNumber("ADR-1000")).toBe(1000);
  for (const bad of ["ADR-000", "ADR-1", "ADR-01", "adr-001", 1, null])
    expect(decisionNumber(bad)).toBeUndefined();
}, 30_000);
