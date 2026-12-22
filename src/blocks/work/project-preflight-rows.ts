import type {
  PreflightDecisionInput,
  PreflightDocDriftInput,
  PreflightNoteInput,
  PreflightPriorityInput,
} from "./project-preflight-rev.ts";

const PRIORITY_LABEL = /^(?:priority[:/])?p([0-4])$/i;
const rec = (v: unknown) =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

export function priorityFromLabels(labels: unknown): number {
  const hits = Array.isArray(labels)
    ? labels.flatMap((l) => {
        const m = typeof l === "string" ? PRIORITY_LABEL.exec(l.trim()) : null;
        return m ? [Number(m[1])] : [];
      })
    : [];
  return hits.length ? Math.min(...hits) : 2;
}

export function preflightRows(input: {
  readonly decisionRows: readonly unknown[];
  readonly noteRows: readonly unknown[];
  readonly issueRows: readonly unknown[];
}): {
  readonly decisions: PreflightDecisionInput[];
  readonly docDrift: PreflightDocDriftInput[];
  readonly notes: PreflightNoteInput[];
  readonly priorities: PreflightPriorityInput[];
} {
  const decisions: PreflightDecisionInput[] = [];
  const docDrift: PreflightDocDriftInput[] = [];
  for (const raw of input.decisionRows) {
    const r = rec(raw);
    const id = str(r?.id);
    const s = str(r?.status);
    if (
      !id ||
      (s !== "adopted" && s !== "proposed" && s !== "superseded") ||
      typeof r?.revision !== "number"
    )
      continue;
    const title = str(rec(r?.title)?.text) ?? str(r?.title) ?? "";
    decisions.push({
      id,
      revision: r.revision,
      status: s,
      title,
      summary: title,
      updatedAt: str(r?.updatedAt) ?? "",
    });
    if (Array.isArray(r?.pendingDocTargets))
      r.pendingDocTargets.forEach((t, i) => {
        if (typeof t === "string" && t)
          docDrift.push({
            id: `${id}-doc-${i + 1}`,
            path: t,
            reason: `Pending doc sync from decision ${id}`,
          });
      });
  }
  const notes: PreflightNoteInput[] = [];
  for (const raw of input.noteRows) {
    const r = rec(raw),
      id = str(r?.id);
    if (id)
      notes.push({
        id,
        text: str(rec(r?.text)?.text) ?? str(r?.text) ?? "",
        source: str(rec(r?.text)?.source) || `memory:${id}`,
        updatedAt: str(r?.updatedAt) ?? "",
      });
  }
  const priorities: PreflightPriorityInput[] = [];
  for (const raw of input.issueRows) {
    const r = rec(raw),
      id = str(r?.id),
      title = str(r?.title),
      s = str(r?.status);
    if (id && title && (s === "open" || s === "closed"))
      priorities.push({
        id,
        title,
        status: s,
        priority: priorityFromLabels(r?.labels),
        updatedAt: str(r?.updatedAt) ?? "",
      });
  }
  return { decisions, docDrift, notes, priorities };
}
