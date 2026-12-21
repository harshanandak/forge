import { ForgeFailure } from "../contract/failure.ts";
import {
  PREFLIGHT_MAX_PRIORITIES,
  packProjectPreflight,
  type PreflightPacket,
} from "../blocks/work/project-preflight.ts";
import type {
  PreflightDecisionInput,
  PreflightDocDriftInput,
  PreflightNoteInput,
  PreflightPriorityInput,
} from "../blocks/work/project-preflight-rev.ts";
import {
  PROJECT_MANIFEST,
  readProjectManifest,
  type ProjectManifest,
} from "./project-manifest.ts";

const PRIORITY_LABEL = /^(?:priority[:/])?p([0-4])$/i;
const MAX_PAGES = 10;
const MAX_NOTES_PAGE = 200;
const PRIORITY_LABELS = ["p0", "p1", "p2", "p3", "p4"] as const;

const fail = (code: string, message: string, repair?: string): never => {
  throw new ForgeFailure({
    code,
    message,
    retry: "never",
    ...(repair ? { repair } : {}),
  });
};
const rec = (v: unknown) =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const itemsOf = (page: unknown, key: string) =>
  Array.isArray(rec(page)?.[key]) ? (rec(page)![key] as unknown[]) : [];

function priorityFromLabels(labels: unknown): number {
  let best = 2;
  if (!Array.isArray(labels)) return best;
  let found = false;
  for (const label of labels) {
    const match =
      typeof label === "string" ? PRIORITY_LABEL.exec(label.trim()) : null;
    if (match && (!found || Number(match[1]) < best)) {
      best = Number(match[1]);
      found = true;
    }
  }
  return best;
}

export function resolvePreflightProject(input: {
  readonly root: string;
  readonly manifestRoot: string;
  readonly requestedProject?: string | undefined;
}): { readonly project: string; readonly manifest: ProjectManifest } {
  const bound = readProjectManifest(input.manifestRoot);
  if (input.manifestRoot !== input.root) {
    const nested = readProjectManifest(input.root);
    if (bound && nested && nested.id !== bound.id)
      fail(
        "INPUT_CONFLICT",
        `Conflicting ${PROJECT_MANIFEST} files found across workspace roots.`,
      );
  }
  if (!bound)
    return fail(
      "CONTEXT_MISSING",
      `No bound ${PROJECT_MANIFEST} found for this workspace.`,
      "Run forge project init to bind this workspace first.",
    );
  const project = bound.name ?? bound.id;
  if (
    input.requestedProject !== undefined &&
    input.requestedProject !== project &&
    input.requestedProject !== bound.id
  )
    fail(
      "WRONG_SCOPE",
      `Requested project "${input.requestedProject}" does not match bound project "${project}".`,
      `Omit project or pass "${project}".`,
    );
  return { project, manifest: bound };
}

type Invoke = (opName: string, payload: unknown) => Promise<unknown>;

async function collectPages(
  op: string | undefined,
  base: Record<string, unknown>,
  field: string,
  invoke: Invoke,
): Promise<unknown[]> {
  if (!op) return [];
  const all: unknown[] = [];
  let after: unknown;
  for (let i = 0; i < MAX_PAGES; i += 1) {
    const page = rec(
      await invoke(op, after === undefined ? base : { ...base, after }),
    );
    all.push(...itemsOf(page, field));
    if (page?.truncated !== true) return all;
    if (page.next === undefined || page.next === after) break;
    after = page.next;
  }
  return fail(
    "LIMIT_EXCEEDED",
    `${op} exceeds the preflight page bound (${MAX_PAGES}).`,
  );
}

async function collectIssues(
  op: string | undefined,
  invoke: Invoke,
): Promise<unknown[]> {
  if (!op) return [];
  const byId = new Map<string, unknown>();
  for (const label of PRIORITY_LABELS) {
    if (byId.size >= PREFLIGHT_MAX_PRIORITIES) break;
    const rows = itemsOf(
      await invoke(op, {
        status: "open",
        labels: [label],
        limit: PREFLIGHT_MAX_PRIORITIES,
      }),
      "items",
    );
    for (const raw of rows) {
      const id = str(rec(raw)?.id);
      if (id && !byId.has(id)) byId.set(id, raw);
    }
  }
  return [...byId.values()];
}

export async function runProjectPreflight(input: {
  readonly root: string;
  readonly manifestRoot: string;
  readonly requestedProject?: string | undefined;
  readonly decisionListOp?: string | undefined;
  readonly memoryListOp?: string | undefined;
  readonly issueListOp?: string | undefined;
  readonly invoke: Invoke;
}): Promise<PreflightPacket> {
  const { project, manifest } = resolvePreflightProject(input);
  const [decisionRows, noteRows, issueRows] = await Promise.all([
    collectPages(
      input.decisionListOp,
      { status: "adopted" },
      "decisions",
      input.invoke,
    ),
    collectPages(
      input.memoryListOp,
      { level: "project", limit: MAX_NOTES_PAGE },
      "notes",
      input.invoke,
    ),
    collectIssues(input.issueListOp, input.invoke),
  ]);
  const decisions: PreflightDecisionInput[] = [];
  const docDrift: PreflightDocDriftInput[] = [];
  for (const raw of decisionRows) {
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
  const notes: PreflightNoteInput[] = noteRows.flatMap((raw) => {
    const r = rec(raw);
    const id = str(r?.id);
    return id
      ? [
          {
            id,
            text: str(rec(r?.text)?.text) ?? str(r?.text) ?? "",
            source: str(rec(r?.text)?.source) || `memory:${id}`,
            updatedAt: str(r?.updatedAt) ?? "",
          },
        ]
      : [];
  });
  const priorities: PreflightPriorityInput[] = issueRows.flatMap((raw) => {
    const r = rec(raw);
    const id = str(r?.id);
    const title = str(r?.title);
    const s = str(r?.status);
    return id && title && (s === "open" || s === "closed")
      ? [
          {
            id,
            title,
            status: s,
            priority: priorityFromLabels(r?.labels),
            updatedAt: str(r?.updatedAt) ?? "",
          },
        ]
      : [];
  });
  const packed = packProjectPreflight({
    project,
    incarnation: manifest.id,
    visibility: "local",
    decisions,
    notes,
    priorities,
    doc_drift: docDrift,
    mandatoryRules: [],
  });
  if (!packed.ok) return fail(packed.refusal.code, packed.refusal.message);
  return packed.packet;
}
