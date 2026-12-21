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
const MAX_ISSUES_PAGE = 1000;
const DEFAULT_PRIORITY = 2;

const fail = (code: string, message: string, repair?: string): never => {
  throw new ForgeFailure({
    code,
    message,
    retry: "never",
    ...(repair ? { repair } : {}),
  });
};
const rec = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
const str = (v: unknown): string | undefined =>
  typeof v === "string" ? v : undefined;
const textOf = (v: unknown): string => str(rec(v)?.text) ?? str(v) ?? "";
const sourceOf = (v: unknown, fb: string): string => str(rec(v)?.source) || fb;
const itemsOf = (page: unknown, key: string): unknown[] =>
  Array.isArray(rec(page)?.[key]) ? (rec(page)![key] as unknown[]) : [];

function priorityFromLabels(labels: unknown): number {
  if (!Array.isArray(labels)) return DEFAULT_PRIORITY;
  let best: number | undefined;
  for (const label of labels) {
    const match =
      typeof label === "string" ? PRIORITY_LABEL.exec(label.trim()) : null;
    if (match && (best === undefined || Number(match[1]) < best))
      best = Number(match[1]);
  }
  return best ?? DEFAULT_PRIORITY;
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
  const first = rec(
    await invoke(op, { status: "open", limit: MAX_ISSUES_PAGE }),
  );
  const byId = new Map<string, unknown>();
  const add = (rows: unknown[]) => {
    for (const raw of rows) {
      const id = str(rec(raw)?.id);
      if (id && !byId.has(id)) byId.set(id, raw);
    }
  };
  add(itemsOf(first, "items"));
  if (first?.truncated === true) {
    for (const label of ["p0", "p1", "p2", "p3", "p4"]) {
      add(
        itemsOf(
          await invoke(op, {
            status: "open",
            labels: [label],
            limit: PREFLIGHT_MAX_PRIORITIES,
          }),
          "items",
        ),
      );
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
    const row = rec(raw);
    const id = str(row?.id);
    const status = str(row?.status);
    if (
      !id ||
      (status !== "adopted" &&
        status !== "proposed" &&
        status !== "superseded") ||
      typeof row?.revision !== "number"
    )
      continue;
    const title = textOf(row?.title);
    decisions.push({
      id,
      revision: row.revision,
      status,
      title,
      summary: title,
      updatedAt: str(row?.updatedAt) ?? "",
    });
    if (Array.isArray(row?.pendingDocTargets))
      row.pendingDocTargets.forEach((t, i) => {
        if (typeof t === "string" && t.length > 0)
          docDrift.push({
            id: `${id}-doc-${i + 1}`,
            path: t,
            reason: `Pending doc sync from decision ${id}`,
          });
      });
  }
  const notes: PreflightNoteInput[] = noteRows.flatMap((raw) => {
    const row = rec(raw);
    const id = str(row?.id);
    return id
      ? [
          {
            id,
            text: textOf(row?.text),
            source: sourceOf(row?.text, `memory:${id}`),
            updatedAt: str(row?.updatedAt) ?? "",
          },
        ]
      : [];
  });
  const priorities: PreflightPriorityInput[] = issueRows.flatMap((raw) => {
    const row = rec(raw);
    const id = str(row?.id);
    const title = str(row?.title);
    const status = str(row?.status);
    return id && title && (status === "open" || status === "closed")
      ? [
          {
            id,
            title,
            status,
            priority: priorityFromLabels(row?.labels),
            updatedAt: str(row?.updatedAt) ?? "",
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
