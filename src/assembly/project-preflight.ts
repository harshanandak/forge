import { canonicalJson } from "../core/config/pointer.ts";
import { ForgeFailure } from "../contract/failure.ts";
import {
  packProjectPreflight,
  type PreflightPacket,
} from "../blocks/work/project-preflight.ts";
import { preflightRows } from "../blocks/work/project-preflight-rows.ts";
import { PROJECT_MANIFEST, readProjectManifest } from "./project-manifest.ts";

const MAX_PAGES = 10;
const MAX_DECISION_READS = 3;
const fail = (
  code: string,
  message: string,
  repair?: string,
  retry: "never" | "safe" = "never",
): never => {
  throw new ForgeFailure({
    code,
    message,
    retry,
    ...(repair ? { repair } : {}),
  });
};
const rec = (v: unknown) =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
const itemsOf = (page: unknown, key: string) =>
  Array.isArray(rec(page)?.[key]) ? (rec(page)![key] as unknown[]) : [];

export function requirePreflightProject(
  requested: string | undefined,
  project: string,
  id: string,
): void {
  if (requested !== undefined && requested !== project && requested !== id)
    fail(
      "WRONG_SCOPE",
      `Requested project "${requested}" does not match bound project "${project}".`,
      `Omit project or pass "${project}".`,
    );
}

export function resolvePreflightProject(input: {
  readonly root: string;
  readonly manifestRoot: string;
  readonly requestedProject?: string | undefined;
}): {
  readonly project: string;
  readonly manifest: NonNullable<ReturnType<typeof readProjectManifest>>;
} {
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
  requirePreflightProject(input.requestedProject, project, bound.id);
  return { project, manifest: bound };
}

type Invoke = (opName: string, payload: unknown) => Promise<unknown>;

export async function collectPages(
  op: string | undefined,
  base: Record<string, unknown>,
  field: string,
  invoke: Invoke,
): Promise<{ rows: unknown[]; pages: number }> {
  if (!op) return { rows: [], pages: 0 };
  const all: unknown[] = [];
  let after: unknown;
  for (let i = 0; i < MAX_PAGES; i += 1) {
    const page = rec(
      await invoke(op, after === undefined ? base : { ...base, after }),
    );
    all.push(...itemsOf(page, field));
    if (page?.truncated !== true) return { rows: all, pages: i + 1 };
    if (page.next === undefined || page.next === after) break;
    after = page.next;
  }
  return fail(
    "LIMIT_EXCEEDED",
    `${op} exceeds the preflight page bound (${MAX_PAGES}).`,
  );
}

export async function collectStableDecisions(
  op: string | undefined,
  invoke: Invoke,
  status: "adopted" | "superseded" = "adopted",
): Promise<unknown[]> {
  if (!op) return [];
  let prev: string | undefined;
  for (let i = 0; i < MAX_DECISION_READS; i += 1) {
    const { rows, pages } = await collectPages(
      op,
      { status },
      "decisions",
      invoke,
    );
    if (pages <= 1) return rows;
    const key = canonicalJson(rows);
    if (key === prev) return rows;
    prev = key;
  }
  return fail(
    "REVISION_CONFLICT",
    "Adopted decisions changed while preflight read multiple pages.",
    "Run preflight again.",
    "safe",
  );
}

export async function runProjectPreflight(input: {
  readonly root: string;
  readonly manifestRoot: string;
  readonly requestedProject?: string | undefined;
  readonly memoryUnavailable?: boolean | undefined;
  readonly decisionListOp?: string | undefined;
  readonly memoryListOp?: string | undefined;
  readonly issueListOp?: string | undefined;
  readonly invoke: Invoke;
}): Promise<PreflightPacket> {
  if (input.memoryUnavailable)
    return fail("UNAVAILABLE", "memory block unavailable");
  if (input.decisionListOp === undefined || input.memoryListOp === undefined)
    return fail(
      "UNAVAILABLE",
      "Memory block is not enabled; enable forge/memory in .forge/config.yaml",
    );
  const { project, manifest } = resolvePreflightProject(input);
  const [decisionRows, notePage, issuePage] = await Promise.all([
    collectStableDecisions(input.decisionListOp, input.invoke),
    collectPages(
      input.memoryListOp,
      { level: "project", limit: 200 },
      "notes",
      input.invoke,
    ),
    collectPages(
      input.issueListOp,
      { status: "open", limit: 1000 },
      "items",
      input.invoke,
    ),
  ]);
  const { decisions, docDrift, notes, priorities } = preflightRows({
    decisionRows,
    noteRows: notePage.rows,
    issueRows: issuePage.rows,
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
