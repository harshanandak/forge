import { ForgeFailure } from "../contract/failure.ts";
import {
  PREFLIGHT_MAX_NOTES,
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
const MAX_PRIORITY_ITEMS = 100;
const DEFAULT_PRIORITY = 2;

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const asString = (v: unknown): string | undefined =>
  typeof v === "string" ? v : undefined;
const untrustedText = (v: unknown): string => {
  const row = asRecord(v);
  return typeof row?.text === "string"
    ? row.text
    : typeof v === "string"
      ? v
      : "";
};
const untrustedSource = (v: unknown, fallback: string): string => {
  const source = asRecord(v)?.source;
  return typeof source === "string" && source.length > 0 ? source : fallback;
};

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
    if (bound !== undefined && nested !== undefined && nested.id !== bound.id)
      throw new ForgeFailure({
        code: "INPUT_CONFLICT",
        message: `Conflicting ${PROJECT_MANIFEST} files found across workspace roots.`,
        retry: "never",
        repair:
          "Run preflight from a single bound workspace root with one matching project manifest.",
      });
  }
  if (bound === undefined)
    throw new ForgeFailure({
      code: "CONTEXT_MISSING",
      message: `No bound ${PROJECT_MANIFEST} found for this workspace.`,
      retry: "never",
      repair: "Run forge project init to bind this workspace first.",
    });
  const project = bound.name ?? bound.id;
  if (
    input.requestedProject !== undefined &&
    input.requestedProject !== project &&
    input.requestedProject !== bound.id
  )
    throw new ForgeFailure({
      code: "WRONG_SCOPE",
      message: `Requested project "${input.requestedProject}" does not match bound project "${project}".`,
      retry: "never",
      repair: `Omit project or pass "${project}".`,
    });
  return { project, manifest: bound };
}

function readDecisionsAndDrift(page: unknown) {
  const decisions: PreflightDecisionInput[] = [];
  const docDrift: PreflightDocDriftInput[] = [];
  const rows = asRecord(page)?.decisions;
  if (!Array.isArray(rows)) return { decisions, docDrift };
  for (const raw of rows) {
    const row = asRecord(raw);
    const id = asString(row?.id);
    const status = asString(row?.status);
    if (
      !id ||
      (status !== "adopted" &&
        status !== "proposed" &&
        status !== "superseded") ||
      typeof row?.revision !== "number"
    )
      continue;
    const title = untrustedText(row?.title);
    decisions.push({
      id,
      revision: row.revision,
      status,
      title,
      summary: title,
      updatedAt: asString(row?.updatedAt) ?? "",
    });
    const pending = row?.pendingDocTargets;
    if (Array.isArray(pending))
      pending.forEach((target, index) => {
        if (typeof target === "string" && target.length > 0)
          docDrift.push({
            id: `${id}-doc-${index + 1}`,
            path: target,
            reason: `Pending doc sync from decision ${id}`,
          });
      });
  }
  return { decisions, docDrift };
}

function readNotes(page: unknown): PreflightNoteInput[] {
  const rows = asRecord(page)?.notes;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((raw) => {
    const row = asRecord(raw);
    const id = asString(row?.id);
    return id
      ? [
          {
            id,
            text: untrustedText(row?.text),
            source: untrustedSource(row?.text, `memory:${id}`),
            updatedAt: asString(row?.updatedAt) ?? "",
          },
        ]
      : [];
  });
}

function readPriorities(page: unknown): PreflightPriorityInput[] {
  const rows = asRecord(page)?.items;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((raw) => {
    const row = asRecord(raw);
    const id = asString(row?.id);
    const title = asString(row?.title);
    const status = asString(row?.status);
    return id && title && (status === "open" || status === "closed")
      ? [
          {
            id,
            title,
            status,
            priority: priorityFromLabels(row?.labels),
            updatedAt: asString(row?.updatedAt) ?? "",
          },
        ]
      : [];
  });
}

export async function runProjectPreflight(input: {
  readonly root: string;
  readonly manifestRoot: string;
  readonly requestedProject?: string | undefined;
  readonly decisionListOp?: string | undefined;
  readonly memoryListOp?: string | undefined;
  readonly issueListOp?: string | undefined;
  readonly invoke: (opName: string, payload: unknown) => Promise<unknown>;
}): Promise<PreflightPacket> {
  const { project, manifest } = resolvePreflightProject(input);
  const call = (op: string | undefined, payload: unknown) =>
    op ? input.invoke(op, payload) : Promise.resolve(undefined);
  const [decisionPage, notePage, issuePage] = await Promise.all([
    call(input.decisionListOp, { status: "adopted" }),
    call(input.memoryListOp, { level: "project", limit: PREFLIGHT_MAX_NOTES }),
    call(input.issueListOp, { status: "open", limit: MAX_PRIORITY_ITEMS }),
  ]);
  const { decisions, docDrift } = readDecisionsAndDrift(decisionPage);
  const packed = packProjectPreflight({
    project,
    incarnation: manifest.id,
    visibility: "local",
    decisions,
    notes: readNotes(notePage),
    priorities: readPriorities(issuePage),
    doc_drift: docDrift,
    mandatoryRules: [],
  });
  if (!packed.ok)
    throw new ForgeFailure({
      code: packed.refusal.code,
      message: packed.refusal.message,
      retry: "never",
    });
  return packed.packet;
}
