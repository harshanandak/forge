import { hosted } from "./hosted-registration.ts";
import { packProjectPreflight } from "../../src/blocks/work/project-preflight.ts";
import {
  activeOrderedDecisions,
  computeSnapshotRev,
  type PreflightDecisionInput,
} from "../../src/blocks/work/project-preflight-rev.ts";
import { preflightRows } from "../../src/blocks/work/project-preflight-rows.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { canonicalJson, isObject } from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { MAX_SCAN_BYTES, MAX_SCAN_ROWS } from "./issue-list.ts";
import { fail, invalid, shownId } from "./issue-read.ts";
import type { DecisionValue } from "../../src/hosted/families.ts";
import { rowUpdatedAt, scanV3Records } from "./v3-reads.ts";
import * as store from "./v3-store.ts";

const decisionRecords = () =>
  hosted.records("memory").actions["decision.propose"];

const VISIBILITY = "cloud";
export const STALE_SNAPSHOT_MAX_DECISIONS = 20;
const encoder = new TextEncoder();
const overBudget = () =>
  fail("UNAVAILABLE", "Preflight is over its read budget");

function decisionRowOf(
  key: string,
  value: unknown,
): PreflightDecisionInput | undefined {
  if (!isObject(value) || !hosted.records("memory").slotValid(key, value))
    throw store.unavailable();
  const row = value as unknown as DecisionValue;
  if (row.status !== "adopted") return undefined;
  return {
    id: row.id,
    revision: decisionRecords().revision(row),
    status: row.status,
    title: row.title,
    summary: row.title,
    updatedAt: row.updatedAt,
  };
}

export function activeDecisionSnapshot(
  db: SqlDatabase,
  image: store.V3Image,
  incarnation: string,
): {
  readonly snapshotRev: string;
  readonly activeDecisionIds: readonly string[];
} {
  let scanBytes = 0;
  const charge = (bytes: number): void => {
    scanBytes += bytes;
    if (scanBytes > MAX_SCAN_BYTES) throw overBudget();
  };
  const decisionRows: PreflightDecisionInput[] = [];
  for (const [key, slot] of image.entries.memory) {
    if ("deleted" in slot || !key.startsWith("decision-")) continue;
    if ("length" in slot) charge(slot.length);
  }
  for (const [key, slot] of image.entries.memory) {
    if ("deleted" in slot || !key.startsWith("decision-")) continue;
    const value = store.readV3Value(db, image, "memory", key);
    if (value === undefined) throw store.unavailable();
    if (!("length" in slot))
      charge(encoder.encode(canonicalJson(value)).length);
    const row = decisionRowOf(key, value);
    if (row !== undefined) decisionRows.push(row);
  }
  const active = activeOrderedDecisions(decisionRows);
  return {
    snapshotRev: computeSnapshotRev(incarnation, VISIBILITY, active),
    activeDecisionIds: active.map((decision) => decision.id),
  };
}

export function assertSnapshotRev(
  db: SqlDatabase,
  image: store.V3Image,
  incarnation: string,
  expectedRev: string,
): void {
  const active = activeDecisionSnapshot(db, image, incarnation);
  if (active.snapshotRev === expectedRev) return;
  const shown = active.activeDecisionIds.slice(0, STALE_SNAPSHOT_MAX_DECISIONS);
  const omitted = active.activeDecisionIds.length - shown.length;
  const listed = shown.length === 0 ? "none" : shown.join(", ");
  const more = omitted > 0 ? ` (+${omitted} more)` : "";
  throw new ForgeFailure({
    code: "STALE_SNAPSHOT",
    message: `Project snapshot changed (${active.snapshotRev}; active decisions: ${listed}${more}). Run project_preflight again, then retry with the new snapshot_rev.`,
    retry: "reconcile_first",
    expected: expectedRev,
    observed: {
      snapshot_rev: active.snapshotRev,
      active_decision_ids: shown,
      ...(omitted > 0 ? { omitted } : {}),
    },
    repair:
      "Run project_preflight again, then retry with the new snapshot_rev.",
  });
}

export function preflightV3Project(
  db: SqlDatabase,
  image: store.V3Image,
  input: unknown,
  _now: number,
  prefix: string,
  project: string,
) {
  if (!isObject(input) || Object.keys(input).some((key) => key !== "project"))
    throw fail("INPUT_INVALID", "input must be { project? }");
  const requested = input.project;
  if (
    requested !== undefined &&
    (typeof requested !== "string" ||
      requested.length < 1 ||
      requested.length > 64)
  )
    throw fail("INPUT_INVALID", "input must be { project? }");
  if (requested !== undefined && requested !== project)
    throw fail(
      "WRONG_SCOPE",
      `Requested project "${requested}" does not match bound project "${project}".`,
    );
  if (image.entries.memory.size + image.entries.record.size > MAX_SCAN_ROWS)
    throw overBudget();
  const incarnation = image.root.incarnation;
  if (typeof incarnation !== "string" || incarnation === "")
    throw store.unavailable();
  let scanBytes = 0;
  const charge = (bytes: number): void => {
    scanBytes += bytes;
    if (scanBytes > MAX_SCAN_BYTES) throw overBudget();
  };
  for (const [key, slot] of image.entries.memory) {
    if ("deleted" in slot) continue;
    if (!key.startsWith("decision-") && !key.startsWith("note-")) continue;
    if ("length" in slot) charge(slot.length);
  }
  for (const slot of image.entries.record.values()) {
    if ("deleted" in slot) continue;
    if ("length" in slot) charge(slot.length);
  }
  const decisionRows: unknown[] = [];
  const noteRows: unknown[] = [];
  for (const [key, slot] of image.entries.memory) {
    if ("deleted" in slot) continue;
    const decision = key.startsWith("decision-");
    if (!decision && !key.startsWith("note-")) continue;
    const value = store.readV3Value(db, image, "memory", key);
    if (
      value === undefined ||
      !isObject(value) ||
      !hosted.records("memory").slotValid(key, value)
    )
      throw store.unavailable();
    if (!("length" in slot))
      charge(encoder.encode(canonicalJson(value)).length);
    if (decision) {
      const row = value as unknown as DecisionValue;
      if (row.status === "adopted")
        decisionRows.push({
          ...row,
          revision: decisionRecords().revision(row),
        });
    } else noteRows.push(value);
  }
  const issueRows: unknown[] = [];
  for (const row of scanV3Records(db, image, charge)) {
    if (row.stored.status !== "open") continue;
    const title = row.value.title;
    if (typeof title !== "string") throw invalid();
    issueRows.push({
      id: shownId(row.id, prefix),
      title,
      status: row.stored.status,
      labels: row.stored.labels,
      updatedAt: rowUpdatedAt(db, image, row),
    });
  }
  const { decisions, docDrift, notes, priorities } = preflightRows({
    decisionRows,
    noteRows,
    issueRows,
  });
  const packed = packProjectPreflight({
    project,
    incarnation,
    visibility: VISIBILITY,
    decisions,
    notes,
    priorities,
    doc_drift: docDrift,
    mandatoryRules: [],
  });
  if (!packed.ok) throw fail(packed.refusal.code, packed.refusal.message);
  return packed.packet;
}
