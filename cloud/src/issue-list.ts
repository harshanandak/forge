import { createHash } from "node:crypto";
import { issueCursor } from "../../src/blocks/work/issue-cursor.ts";
import manifest from "../../src/blocks/work/forge.block.json" with { type: "json" };
import type { TrackerItem } from "../../src/generated/types.ts";
import type { SqlRow } from "../../src/ports/store.ts";
import {
  INDEX_BATCH,
  INDEX_PAGE,
  INDEX_STATUS,
  ISSUE_INDEX,
} from "./issue-index.ts";
import {
  configured,
  fail,
  holdsLease,
  invalid,
  issueRecord,
  leaseOf,
  minted,
  schemas,
  shownId,
  shownItem,
  storedId,
  type IssueViews,
} from "./issue-read.ts";

type Input = {
  after?: string;
  blocked?: boolean;
  stale?: boolean;
  parent?: string;
  kind?: string;
  label?: string[];
  labels?: string[];
  status?: string;
  createdSince?: string;
  ready?: boolean;
  limit?: number;
};
type Stored = {
  status: string;
  kind?: string;
  parent?: string;
  labels: string[];
  createdAt: string;
  dependsOn: string[];
  prefix?: unknown;
};

/** Ready mode: open, unblocked, unleased issues only, ranked by `labelOrder`. */
export type ReadyMode = { readonly labelOrder: readonly string[] };
/** Blocked: open with a dependency that is missing or not closed. Stale: open with an unreleased, expired lease. */
export type ListMode = "blocked" | "stale";
export const MAX_SCAN_ROWS = 10_000;
export const MAX_SCAN_BYTES = 8 * 1024 * 1024;
for (const op of [
  "issue.list",
  "issue.ready",
  "issue.blocked",
  "issue.stale",
] as const) {
  if (manifest.operations[op].input !== "schemas/ListItemsInput.json")
    throw new Error(`${op} no longer declares schemas/ListItemsInput.json`);
  if (manifest.operations[op].output !== "schemas/ListItemsOutput.json")
    throw new Error(`${op} no longer declares schemas/ListItemsOutput.json`);
}

/** The first `order` label a stored issue carries, as its rank; no match ranks last. */
const rank = (order: readonly string[], issue: Stored): number => {
  const at = order.findIndex((label) => issue.labels.includes(label));
  return at === -1 ? order.length : at;
};

const BATCH = 64;
const ISSUE = "issue:";

const names = (text: unknown): string[] => {
  const parsed: unknown = typeof text === "string" ? JSON.parse(text) : null;
  if (!Array.isArray(parsed) || !parsed.every((n) => typeof n === "string"))
    throw invalid();
  return parsed;
};
const indexed = <T>(read: () => T): T => {
  try {
    return read();
  } catch (error) {
    if (String(error).toLowerCase().includes(`no such table: ${ISSUE_INDEX}`))
      throw fail("UNAVAILABLE", "Issue index needs POST /p/<project>/upgrade");
    throw error;
  }
};
const usable = (row: SqlRow, prefix: string): SqlRow => {
  if (Number(row.ok) === 2)
    throw fail(
      "UNAVAILABLE",
      `Issue ${shownId(String(row.key).slice(ISSUE.length), prefix)} is over its read budget`,
    );
  if (Number(row.ok) !== 1) throw invalid();
  return row;
};
const stored = (row: SqlRow, prefix: string): Stored => {
  usable(row, prefix);
  return {
    status: String(row.status),
    ...(typeof row.kind === "string" ? { kind: row.kind } : {}),
    ...(typeof row.parent === "string" ? { parent: row.parent } : {}),
    labels: names(row.labels),
    createdAt: String(row.created_at),
    dependsOn: names(row.depends_on),
  };
};

export function issuePage<T extends { id: string }>(
  rows: T[],
  input: Input,
  mode?: string,
  order: readonly string[] = [],
): { page: T[]; truncated: boolean; next?: string } {
  const { offset, limit, cursor } = issueCursor(
    input,
    mode,
    order,
    rows.length,
    () => rows.map((row) => row.id),
    (text) => createHash("sha256").update(text).digest("hex"),
    (code, message) => {
      throw fail(code, message);
    },
  );
  const end = offset + limit;
  const page = rows.slice(offset, end);
  return end < rows.length
    ? { page, truncated: true, next: cursor(end) }
    : { page, truncated: false };
}

/** The issues in key order, `limit` at most, and whether more were stored than were returned. */
export function listIssues(
  views: IssueViews,
  input: unknown,
  now: number,
  prefix: string,
  ready?: ReadyMode,
  mode?: ListMode,
): { items: TrackerItem[]; truncated: boolean; next?: string } {
  configured(prefix);
  const continuation = (input as Input | null)?.after;
  if (
    schemas().validate("#", input).length > 0 ||
    (continuation !== undefined &&
      !/^[1-9]\d*:[a-f0-9]{64}$/.test(continuation))
  )
    throw fail("INPUT_INVALID", "Invalid issue list input");
  const { label = [], labels = [], ...by } = input as Input;
  const parent =
    by.parent === undefined || by.parent === "none"
      ? undefined
      : storedId(by.parent, prefix, minted(views.records));
  const since = by.createdSince === undefined ? 0 : Date.parse(by.createdSince);
  const statuses = new Map<string, string>();
  const closed = (dep: string) => {
    if (statuses.has(dep)) return statuses.get(dep) === "closed";
    const row = indexed(() =>
      views.records?.get(INDEX_STATUS, [`${ISSUE}${dep}`]),
    );
    return row !== undefined && usable(row, prefix).status === "closed";
  };
  const leases = new Map<string, ReturnType<typeof leaseOf>>();
  const lease = (id: string) => {
    if (!leases.has(id)) leases.set(id, leaseOf(views, id));
    return leases.get(id);
  };
  const wanted = [...labels, ...label];
  const onlyReady =
    mode === undefined && (ready !== undefined || by.ready === true);
  const plain = mode === undefined && ready === undefined;
  const inMode = (id: string, v: Stored, kind: ListMode): boolean => {
    if (v.status !== "open") return false;
    if (kind === "blocked") return v.dependsOn.some((dep) => !closed(dep));
    const held = lease(id);
    return (
      !holdsLease(held, now) &&
      held !== undefined &&
      held.releasedAt === undefined &&
      Date.parse(String(held.expiresAt)) <= now
    );
  };
  const order = ready?.labelOrder ?? [];
  const picked: { id: string; rank: number; size: number }[] = [];
  let after = ISSUE;
  for (;;) {
    const rows = indexed(() => {
      const entries = views.records?.get(INDEX_BATCH, [after, BATCH])?.entries;
      const group = JSON.parse(String(entries ?? "[]")) as SqlRow[];
      return group.some((row) => row === null)
        ? views.records!.all(INDEX_PAGE, [after, BATCH])
        : group;
    });
    const checked = rows.map((row) => ({
      id: String(row.key).slice(ISSUE.length),
      v: stored(row, prefix),
      size: Number(row.size),
    }));
    for (const { id, v } of checked) statuses.set(id, v.status);
    for (const { id, v, size } of checked) {
      const ok =
        (by.parent === undefined || v.parent === parent) &&
        (by.kind === undefined || v.kind === by.kind) &&
        wanted.every((name) => v.labels.includes(name)) &&
        (by.status === undefined || v.status === by.status) &&
        (by.createdSince === undefined || Date.parse(v.createdAt) >= since) &&
        (!(mode === "blocked" || (plain && by.blocked)) ||
          inMode(id, v, "blocked")) &&
        (!(mode === "stale" || (plain && by.stale)) ||
          inMode(id, v, "stale")) &&
        (!onlyReady ||
          (v.status === "open" &&
            v.dependsOn.every(closed) &&
            !holdsLease(lease(id), now)));
      if (!ok) continue;
      picked.push({ id, rank: rank(order, v), size });
    }
    if (rows.length < BATCH) break;
    after = String(rows.at(-1)!.key);
  }
  const ranked =
    order.length === 0 ? picked : picked.toSorted((a, b) => a.rank - b.rank);
  const { page, ...paging } = issuePage(
    ranked,
    input as Input,
    ready ? "ready" : mode,
    order,
  );
  if (page.reduce((sum, p) => sum + p.size, 0) > MAX_SCAN_BYTES)
    throw fail("UNAVAILABLE", "Issue list is over its read budget");
  return {
    items: page.map(({ id }) => {
      const full = issueRecord(views, id);
      if (full === undefined) throw invalid();
      return shownItem(full, id, lease(id), now, prefix);
    }),
    ...paging,
  };
}
