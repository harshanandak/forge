import { ForgeFailure } from "../contract/failure.ts";
import {
  packProjectPreflight,
  type PreflightPacket,
} from "../blocks/work/project-preflight.ts";
import { preflightRows } from "../blocks/work/project-preflight-rows.ts";
import { PROJECT_MANIFEST, readProjectManifest } from "./project-manifest.ts";

const MAX_PAGES = 10;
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
const itemsOf = (page: unknown, key: string) =>
  Array.isArray(rec(page)?.[key]) ? (rec(page)![key] as unknown[]) : [];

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
  const [decisionRows, noteRows, issueRows] = await Promise.all([
    collectPages(
      input.decisionListOp,
      { status: "adopted" },
      "decisions",
      input.invoke,
    ),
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
    noteRows,
    issueRows,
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
