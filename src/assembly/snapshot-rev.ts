import {
  activeOrderedDecisions,
  computeSnapshotRev,
  type PreflightDecisionInput,
} from "../blocks/work/project-preflight-rev.ts";
import { ForgeFailure } from "../contract/failure.ts";
import type { StateOwner } from "../core/state/index.ts";

export const SNAPSHOT_REV_PATTERN: RegExp = /^sha256:[0-9a-f]{64}$/;
export const SNAPSHOT_REV_INVALID_MESSAGE =
  "snapshot_rev must be sha256:<64 lowercase hex characters>";
export const STALE_SNAPSHOT_MAX_DECISIONS = 20;
const LOCAL_VISIBILITY = "local";
const DECISION_PREFIX = "decision/";

export const SUPPORTED_SNAPSHOT_REV_OPS: ReadonlySet<string> = new Set([
  "decision.propose",
  "decision.adopt",
  "decision.supersede",
  "decision.doc-sync",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function snapshotRevFromInput(
  blockId: string | undefined,
  op: string,
  input: unknown,
): string | undefined {
  if (blockId !== "forge/memory" && blockId !== "forge/work") return undefined;
  if (!isRecord(input) || !("snapshot_rev" in input)) return undefined;
  const value = input.snapshot_rev;
  if (value === undefined) return undefined;
  if (blockId !== "forge/memory" || !SUPPORTED_SNAPSHOT_REV_OPS.has(op))
    throw new ForgeFailure({
      code: "INPUT_INVALID",
      message: `Operation ${op} does not support snapshot_rev`,
      retry: "never",
    });
  if (typeof value !== "string" || !SNAPSHOT_REV_PATTERN.test(value))
    throw new ForgeFailure({
      code: "INPUT_INVALID",
      message: SNAPSHOT_REV_INVALID_MESSAGE,
      retry: "never",
    });
  return value;
}

export function assertLocalSnapshotRev(
  owner: StateOwner,
  namespace: string,
  incarnation: string,
  expectedRev: string,
): void {
  const decisionRows: PreflightDecisionInput[] = [];
  for (const record of owner.list(namespace, DECISION_PREFIX)) {
    const value = record.value;
    if (
      !isRecord(value) ||
      typeof value.id !== "string" ||
      value.status !== "adopted"
    )
      continue;
    const title = typeof value.title === "string" ? value.title : "";
    decisionRows.push({
      id: value.id,
      revision: record.revision,
      status: "adopted",
      title,
      summary: title,
      updatedAt: record.updatedAt,
    });
  }
  const active = activeOrderedDecisions(decisionRows);
  const currentRev = computeSnapshotRev(incarnation, LOCAL_VISIBILITY, active);
  if (currentRev === expectedRev) return;
  const activeIds = active.map((decision) => decision.id);
  const shown = activeIds.slice(0, STALE_SNAPSHOT_MAX_DECISIONS);
  const omitted = activeIds.length - shown.length;
  const listed = shown.length === 0 ? "none" : shown.join(", ");
  const more = omitted > 0 ? ` (+${omitted} more)` : "";
  throw new ForgeFailure({
    code: "STALE_SNAPSHOT",
    message: `Project snapshot changed (${currentRev}; active decisions: ${listed}${more}). Run forge preflight again, then retry with the new snapshot_rev.`,
    retry: "reconcile_first",
    expected: expectedRev,
    observed: {
      snapshot_rev: currentRev,
      active_decision_ids: shown,
      ...(omitted > 0 ? { omitted } : {}),
    },
    repair: "Run forge preflight again, then retry with the new snapshot_rev.",
  });
}
