import { createHash } from "node:crypto";
import { fenceUntrusted } from "../../contract/untrusted.ts";
import type { UntrustedContent } from "../../generated/types.ts";

export const PREFLIGHT_MAX_DELTA_HISTORY = 16;
export const PREFLIGHT_MAX_DELTA_ITEMS = 10;

export type PreflightSection =
  "decisions" | "delta" | "priorities" | "notes" | "doc_drift";
type Scoped = { project?: string; incarnation?: string; visibility?: string };
type Meta = { id: string; updatedAt: string };
export type PreflightDecisionInput = Scoped &
  Meta & {
    revision: number;
    status: "adopted" | "proposed" | "superseded";
    title: string;
    summary: string;
  };
export type PreflightNoteInput = Scoped &
  Meta & { text: string; source: string; visible?: boolean };
export type PreflightPriorityInput = Scoped &
  Meta & { title: string; status: "open" | "closed"; priority: number };
export type PreflightDocDriftInput = {
  id: string;
  path: string;
  reason: string;
};
export type PreflightHistoryEntry = {
  rev: string;
  decisions: readonly PreflightDecisionInput[];
};
export type PreflightStateInput = {
  project: string;
  incarnation: string;
  visibility: string;
  decisions: readonly PreflightDecisionInput[];
  notes: readonly PreflightNoteInput[];
  priorities: readonly PreflightPriorityInput[];
  doc_drift: readonly PreflightDocDriftInput[];
  mandatoryRules: readonly string[];
  priorRev?: string;
  history?: readonly PreflightHistoryEntry[];
  maxBytes?: number;
};

export type PreflightRefusal = {
  code: "TORN_SNAPSHOT" | "WRONG_SCOPE";
  message: string;
};
export type PreflightOmission = {
  section: PreflightSection;
  count: number;
  bytes: number;
  reason: "byte_cap" | "count_cap";
};
export type PreflightDeltaItem = {
  id: string;
  revision: number;
  title: UntrustedContent;
  summary: UntrustedContent;
};
export type PreflightDelta = {
  fromRev: string;
  added: readonly PreflightDeltaItem[];
  changed: readonly PreflightDeltaItem[];
  retired: readonly PreflightDeltaItem[];
};

const encoder = new TextEncoder();
const utf8 = (s: string) => encoder.encode(s).length;
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export const activeOrderedDecisions = (
  list: readonly PreflightDecisionInput[],
): PreflightDecisionInput[] =>
  list
    .filter((d) => d.status === "adopted")
    .toSorted((a, b) => cmp(a.id, b.id) || a.revision - b.revision);

export function checkPreflightScope(
  input: PreflightStateInput,
): PreflightRefusal | undefined {
  const rows: [string, readonly (Scoped & { id: string })[]][] = [
    ["Decision", input.decisions],
    ["Note", input.notes],
    ["Priority", input.priorities],
  ];
  for (const [kind, items] of rows) {
    for (const x of items) {
      if (x.project !== undefined && x.project !== input.project)
        return {
          code: "WRONG_SCOPE",
          message: `${kind} ${x.id} belongs to ${x.project}`,
        };
      if (x.incarnation !== undefined && x.incarnation !== input.incarnation)
        return {
          code: "TORN_SNAPSHOT",
          message: `${kind} ${x.id} incarnation mismatch`,
        };
      if (x.visibility !== undefined && x.visibility !== input.visibility)
        return {
          code: "TORN_SNAPSHOT",
          message: `${kind} ${x.id} visibility mismatch`,
        };
    }
  }
  return undefined;
}

export function computeSnapshotRev(
  incarnation: string,
  visibility: string,
  activeDecisions: readonly Pick<PreflightDecisionInput, "id" | "revision">[],
): string {
  const decisions = [...activeDecisions]
    .sort((a, b) => cmp(a.id, b.id) || a.revision - b.revision)
    .map(({ id, revision }) => ({ id, revision }));
  const payload = JSON.stringify({ incarnation, visibility, decisions });
  return `sha256:${createHash("sha256").update(payload).digest("hex")}`;
}

export const toPreflightDeltaItem = (
  d: PreflightDecisionInput,
): PreflightDeltaItem => {
  const src = `decision/${d.id}@r${d.revision}`;
  return {
    id: d.id,
    revision: d.revision,
    title: fenceUntrusted(d.title, src, d.updatedAt),
    summary: fenceUntrusted(d.summary, src, d.updatedAt),
  };
};

export function buildPreflightDelta(
  current: readonly PreflightDecisionInput[],
  priorRev: string,
  snapshotRev: string,
  history: readonly PreflightHistoryEntry[],
): {
  reorient: boolean;
  delta?: PreflightDelta;
  omittedCount: number;
  omittedBytes: number;
} {
  if (priorRev === snapshotRev)
    return {
      reorient: false,
      delta: { fromRev: priorRev, added: [], changed: [], retired: [] },
      omittedCount: 0,
      omittedBytes: 0,
    };
  const prior = history
    .slice(-PREFLIGHT_MAX_DELTA_HISTORY)
    .find((e) => e.rev === priorRev);
  if (!prior) return { reorient: true, omittedCount: 0, omittedBytes: 0 };
  const pMap = new Map(
    activeOrderedDecisions(prior.decisions).map((d) => [d.id, d]),
  );
  const cMap = new Map(activeOrderedDecisions(current).map((d) => [d.id, d]));
  const added: PreflightDeltaItem[] = [];
  const changed: PreflightDeltaItem[] = [];
  const retired: PreflightDeltaItem[] = [];
  for (const [id, d] of cMap) {
    const old = pMap.get(id);
    if (!old) added.push(toPreflightDeltaItem(d));
    else if (
      old.revision !== d.revision ||
      old.title !== d.title ||
      old.summary !== d.summary
    )
      changed.push(toPreflightDeltaItem(d));
  }
  for (const [id, old] of pMap)
    if (!cMap.has(id)) retired.push(toPreflightDeltaItem(old));
  const dropped = [added, changed, retired].flatMap((a) =>
    a.slice(PREFLIGHT_MAX_DELTA_ITEMS),
  );
  const cap = (a: PreflightDeltaItem[]) =>
    a.slice(0, PREFLIGHT_MAX_DELTA_ITEMS);
  return {
    reorient: false,
    delta: {
      fromRev: priorRev,
      added: cap(added),
      changed: cap(changed),
      retired: cap(retired),
    },
    omittedCount: dropped.length,
    omittedBytes: dropped.reduce((s, d) => s + utf8(JSON.stringify(d)), 0),
  };
}
