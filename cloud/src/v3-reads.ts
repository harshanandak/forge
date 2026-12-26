import ItemRef from "../../src/blocks/work/schemas/ItemRef.json" with { type: "json" };
import { canonicalJson, isObject } from "../../src/core/config/pointer.ts";
import type { Actor, TrackerItem } from "../../src/generated/types.ts";
import * as validators from "../../src/generated/validators.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import {
  COMMENTS_PAGE_BYTES,
  commentsAfter,
  validateCommentsInput,
} from "./issue-comments.ts";
import { MAX_SCAN_BYTES, MAX_SCAN_ROWS } from "./issue-list.ts";
import { commentSlotValid, linkSlotValid } from "./v3-authority.ts";
import {
  configured,
  fail,
  holdsLease,
  invalid,
  MAX_SHOW_RESPONSE_BYTES,
  schemas,
  shownItem,
  storedId,
} from "./issue-read.ts";
import {
  noteTouch,
  recordNumber,
  type Touch,
} from "./v3-record-transitions.ts";
import { minted } from "./v3-refusals.ts";
import * as store from "./v3-store.ts";

const encoder = new TextEncoder();

function touches(db: SqlDatabase, image: store.V3Image): Map<string, Touch> {
  if (image.touched) return image.touched;
  const touched = new Map<string, Touch>();
  for (const key of image.entries.outcome.keys())
    noteTouch(touched, store.readV3Value(db, image, "outcome", key)?.outcome);
  return (image.touched = touched);
}

function updatedAtOf(
  db: SqlDatabase,
  image: store.V3Image,
  key: string,
  revision: number,
  value: Record<string, unknown>,
): unknown {
  const updatedAt = image.entries.record.get(key)?.updatedAt;
  if (updatedAt !== undefined) return updatedAt;
  if (revision === 1) return value.createdAt;
  const touch = touches(db, image).get(key);
  if (touch?.revision !== revision) throw store.unavailable();
  return touch.updatedAt;
}

function showV3IssueWithLease(
  db: SqlDatabase,
  image: store.V3Image,
  input: unknown,
  now: number,
  prefix: string,
): {
  readonly item: TrackerItem;
  readonly id: string;
  readonly lease: Record<string, unknown> | undefined;
} {
  configured(prefix);
  if (schemas().validate(ItemRef.$ref, input).length > 0)
    throw fail("INPUT_INVALID", "input must be { id } with a valid issue id");
  const id = storedId((input as { id: string }).id, prefix, minted(image));
  const key = `r${id.slice(5)}`;
  const revision = image.entries.record.get(key)?.revision;
  const value = store.readV3Value(db, image, "record", key);
  if (revision === undefined || value === undefined)
    throw fail("NOT_FOUND", "Issue was not found");
  if (!isObject(value)) throw invalid();
  const subject = `issue:${id}`;
  const rawLease = store.readV3Value(db, image, "lease", subject);
  if (
    rawLease !== undefined &&
    (!isObject(rawLease) || rawLease.subject !== subject)
  )
    throw invalid();
  const lease = isObject(rawLease) ? rawLease : undefined;
  const record = {
    namespace: "forge/work",
    key: subject,
    value,
    revision,
    updatedAt: updatedAtOf(db, image, key, revision, value),
  };
  return {
    item: shownItem(record, id, lease, now, prefix),
    id,
    lease,
  };
}

export function showV3Issue(
  db: SqlDatabase,
  image: store.V3Image,
  input: unknown,
  now: number,
  prefix: string,
): TrackerItem {
  return showV3IssueWithLease(db, image, input, now, prefix).item;
}

type CommentSlot = {
  id: string;
  body: string;
  updatedAt: string;
  updatedBy?: Actor;
};

function commentSlot(key: string, value: unknown): CommentSlot {
  if (!isObject(value) || !commentSlotValid(key, value))
    throw store.unavailable();
  return value as unknown as CommentSlot;
}

export function commentsV3(
  db: SqlDatabase,
  image: store.V3Image,
  input: unknown,
  _now: number,
  prefix: string,
): { records: Record<string, unknown>[]; truncated?: true; cursor?: string } {
  configured(prefix);
  const query = validateCommentsInput(input);
  const id = storedId(query.id, prefix, minted(image));
  const number = id.slice(5);
  if (image.load("record", `r${number}`) === undefined)
    throw fail("NOT_FOUND", `Issue ${query.id} was not found`);
  const remaining = commentsAfter(
    commentNumbers(image, number).map((commentNumber) => ({
      key: `comment:${id}:${commentNumber}`,
      commentNumber,
    })),
    query.cursor,
  );
  const records: Record<string, unknown>[] = [];
  let bytes = 0;
  let last: string | undefined;
  let truncated = false;
  for (let index = 0; index < remaining.length; index++) {
    if (query.limit !== undefined && records.length >= query.limit) {
      truncated = true;
      break;
    }
    const { key, commentNumber } = remaining[index]!;
    const stored = loadComment(db, image, number, commentNumber);
    const record: Record<string, unknown> = {
      namespace: "forge/work",
      key,
      revision: 1,
      value: { id: stored.id, body: stored.body },
      updatedAt: stored.updatedAt,
      ...(stored.updatedBy === undefined
        ? {}
        : { updatedBy: stored.updatedBy }),
    };
    if (!validators.validateStateRecord(record).ok) throw store.unavailable();
    const next =
      (records.length > 0 ? 1 : 0) +
      encoder.encode(canonicalJson(record)).length;
    if (records.length > 0 && bytes + next > COMMENTS_PAGE_BYTES) {
      truncated = true;
      break;
    }
    records.push(record);
    bytes += next;
    last = key;
  }
  return truncated
    ? {
        records,
        truncated: true,
        cursor: last!,
      }
    : { records };
}

interface ImageStamp {
  readonly root: store.V3Image["root"];
  readonly head: number;
  readonly recordSize: number;
  readonly outcomeSize: number;
  readonly eventWatermark: number;
  readonly tailBytes: number;
}
function canUseCache(image: store.V3Image): boolean {
  return !image.stale && image.staged.length === 0;
}
function stampOf(image: store.V3Image): ImageStamp {
  return {
    root: image.root,
    head: image.head,
    recordSize: image.entries.record.size,
    outcomeSize: image.entries.outcome.size,
    eventWatermark: image.eventWatermark,
    tailBytes: image.tailBytes,
  };
}
function sameStamp(stamp: ImageStamp, image: store.V3Image): boolean {
  return (
    stamp.root === image.root &&
    stamp.head === image.head &&
    stamp.recordSize === image.entries.record.size &&
    stamp.outcomeSize === image.entries.outcome.size &&
    stamp.eventWatermark === image.eventWatermark &&
    stamp.tailBytes === image.tailBytes
  );
}

const READ_INDEX_CACHE_BUDGET_BYTES = 8 * 1024 * 1024;

interface BoundedImageCache<T> {
  get(image: store.V3Image): T | undefined;
  set(image: store.V3Image, value: T, bytes: number): boolean;
  bytes(): number;
  count(): number;
}

function createBoundedImageCache<T>(budgetBytes: number): BoundedImageCache<T> {
  const byImage = new WeakMap<
    store.V3Image,
    { readonly value: T; readonly bytes: number; readonly token: symbol }
  >();
  const lru = new Map<
    symbol,
    { readonly ref: WeakRef<store.V3Image>; readonly bytes: number }
  >();
  let totalBytes = 0;

  const sweep = () => {
    for (const [token, slot] of lru) {
      if (slot.ref.deref() !== undefined) continue;
      lru.delete(token);
      totalBytes -= slot.bytes;
    }
  };

  return {
    get(image) {
      const entry = byImage.get(image);
      if (entry === undefined) return undefined;
      const slot = lru.get(entry.token);
      if (slot !== undefined) {
        lru.delete(entry.token);
        lru.set(entry.token, slot);
      }
      return entry.value;
    },
    set(image, value, bytes) {
      const prev = byImage.get(image);
      if (prev !== undefined) {
        byImage.delete(image);
        if (lru.delete(prev.token)) totalBytes -= prev.bytes;
      }
      if (bytes > budgetBytes) return false;
      sweep();
      while (totalBytes + bytes > budgetBytes && lru.size > 0) {
        const oldest = lru.entries().next().value;
        if (oldest === undefined) break;
        const [oldToken, oldSlot] = oldest;
        lru.delete(oldToken);
        totalBytes -= oldSlot.bytes;
        const oldImage = oldSlot.ref.deref();
        if (oldImage !== undefined) byImage.delete(oldImage);
      }
      const token = Symbol();
      byImage.set(image, { value, bytes, token });
      lru.set(token, { ref: new WeakRef(image), bytes });
      totalBytes += bytes;
      return true;
    },
    bytes() {
      sweep();
      return totalBytes;
    },
    count() {
      sweep();
      return lru.size;
    },
  };
}

interface IssueSlotIndex {
  readonly root: store.V3Image["root"];
  readonly head: number;
  readonly size: number;
  readonly byIssue: ReadonlyMap<string, readonly number[]>;
  readonly invalid: ReadonlySet<string>;
}

const commentIndexes = createBoundedImageCache<IssueSlotIndex>(2 * 1024 * 1024);
const linkIndexes = createBoundedImageCache<IssueSlotIndex>(2 * 1024 * 1024);

function slotIndexBytes(index: IssueSlotIndex): number {
  let bytes = 128 + index.byIssue.size * 96 + index.invalid.size * 48;
  for (const list of index.byIssue.values()) bytes += list.length * 8;
  return bytes;
}

function buildSlotIndex(
  entries: ReadonlyMap<string, unknown>,
  root: store.V3Image["root"],
  head: number,
  tag: "c" | "l",
): IssueSlotIndex {
  const byIssue = new Map<string, number[]>();
  const invalid = new Set<string>();
  for (const key of entries.keys()) {
    if (!key.startsWith(tag)) continue;
    const dot = key.indexOf(".");
    if (dot <= 1) continue;
    const issue = key.slice(1, dot);
    const suffix = key.slice(dot + 1);
    const n = Number(suffix);
    if (!/^[1-9]\d*$/.test(suffix) || !Number.isSafeInteger(n)) {
      invalid.add(issue);
      continue;
    }
    const list = byIssue.get(issue);
    if (list === undefined) byIssue.set(issue, [n]);
    else list.push(n);
  }
  for (const list of byIssue.values()) list.sort((a, b) => a - b);
  return { root, head, size: entries.size, byIssue, invalid };
}

function indexedNumbers(
  cache: BoundedImageCache<IssueSlotIndex>,
  image: store.V3Image,
  entries: ReadonlyMap<string, unknown>,
  tag: "c" | "l",
  number: string,
): readonly number[] {
  const cacheable = canUseCache(image);
  let index = cacheable ? cache.get(image) : undefined;
  if (
    index === undefined ||
    index.root !== image.root ||
    index.head !== image.head ||
    index.size !== entries.size
  ) {
    index = buildSlotIndex(entries, image.root, image.head, tag);
    if (cacheable) cache.set(image, index, slotIndexBytes(index));
  }
  if (index.invalid.has(number)) throw store.unavailable();
  return index.byIssue.get(number) ?? [];
}

function commentNumbers(
  image: store.V3Image,
  number: string,
): readonly number[] {
  return indexedNumbers(
    commentIndexes,
    image,
    image.entries.comment,
    "c",
    number,
  );
}

function loadComment(
  db: SqlDatabase,
  image: store.V3Image,
  number: string,
  commentNumber: number,
): CommentSlot {
  const key = `c${number}.${commentNumber}`;
  return commentSlot(key, store.readV3Value(db, image, "comment", key));
}

type LinkSlot = {
  id: string;
  relation: string;
  url: string;
  updatedAt: string;
  updatedBy?: Actor;
};

function linkSlot(key: string, value: unknown): LinkSlot {
  if (!isObject(value) || !linkSlotValid(key, value)) throw store.unavailable();
  return value as unknown as LinkSlot;
}

function linkSlots(image: store.V3Image, id: string) {
  const number = id.slice(5);
  const numbers = indexedNumbers(
    linkIndexes,
    image,
    image.entries.link,
    "l",
    number,
  );
  return numbers.map((n) => {
    const key = `l${number}.${n}`;
    return {
      n,
      stored: linkSlot(key, image.load("link", key)),
    };
  });
}

export function linksForStoredIssueV3(
  image: store.V3Image,
  id: string,
): { records: Record<string, unknown>[] } {
  const slots = linkSlots(image, id);
  if (slots.length > MAX_SCAN_ROWS)
    throw fail("UNAVAILABLE", "Issue links are over their read budget");
  const records: Record<string, unknown>[] = [];
  for (const { n, stored } of slots) {
    const record: Record<string, unknown> = {
      namespace: "forge/work",
      key: `link:${id}:${n}`,
      revision: 1,
      value: { id: stored.id, relation: stored.relation, url: stored.url },
      updatedAt: stored.updatedAt,
      ...(stored.updatedBy === undefined
        ? {}
        : { updatedBy: stored.updatedBy }),
    };
    if (!validators.validateStateRecord(record).ok) throw store.unavailable();
    records.push(record);
  }
  const bytes = records.reduce(
    (sum, record) => sum + encoder.encode(canonicalJson(record)).length,
    0,
  );
  if (bytes > MAX_SHOW_RESPONSE_BYTES)
    throw fail("UNAVAILABLE", "Issue links are over their read budget");
  return { records };
}

export function linksV3(
  _db: SqlDatabase,
  image: store.V3Image,
  input: unknown,
  _now: number,
  prefix: string,
): { records: Record<string, unknown>[] } {
  configured(prefix);
  if (schemas().validate(ItemRef.$ref, input).length > 0)
    throw fail("INPUT_INVALID", "input must be { id } with a valid issue id");
  const given = (input as { id: string }).id;
  const id = storedId(given, prefix, minted(image));
  const number = id.slice(5);
  if (image.load("record", `r${number}`) === undefined)
    throw fail("NOT_FOUND", `Issue ${given} was not found`);
  return linksForStoredIssueV3(image, id);
}

export function newestDelivery(
  image: store.V3Image,
  issueId: string,
): { key: string; revision: number; value: unknown } | undefined {
  if (!/^work-[1-9]\d*$/.test(issueId)) throw store.unavailable();
  const delivered = linkSlots(image, issueId).filter(
    ({ stored }) => stored.relation === "delivers",
  );
  const newest = delivered.at(-1);
  if (newest === undefined) return undefined;
  const { id, relation, url } = newest.stored;
  return {
    key: `link:${issueId}:${newest.n}`,
    revision: 1,
    value: { id, relation, url },
  };
}

type Input = {
  parent?: string;
  kind?: string;
  label?: string[];
  labels?: string[];
  status?: string;
  createdSince?: string;
  ready?: boolean;
  blocked?: boolean;
  stale?: boolean;
  limit?: number;
};
type ListOrder = "updated" | "id";
type Cursor =
  | {
      readonly order: "updated";
      readonly updatedAt: number;
      readonly id: number;
    }
  | { readonly order: "id"; readonly id: number };
type Stored = {
  status: string;
  kind?: string;
  parent?: string;
  labels: string[];
  createdAt: string;
  dependsOn: string[];
};
type Row = {
  id: string;
  key: string;
  numericId: number;
  revision: number;
  value: Record<string, unknown>;
  stored: Stored;
  size: number;
  updatedAt: string | undefined;
};
const CLOUD_LABEL_ORDER: readonly string[] = [];
const strings = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.every((name): name is string => typeof name === "string");

function storedOf(id: string, value: Record<string, unknown>): Stored {
  const { status, kind, parent, labels, createdAt, dependsOn } = value;
  if (
    value.id !== id ||
    typeof status !== "string" ||
    !strings(labels) ||
    typeof createdAt !== "string" ||
    !strings(dependsOn)
  )
    throw invalid();
  return {
    status,
    ...(typeof kind === "string" ? { kind } : {}),
    ...(typeof parent === "string" ? { parent } : {}),
    labels,
    createdAt,
    dependsOn,
  };
}

export function scanV3Records(
  db: SqlDatabase,
  image: store.V3Image,
  onInlineSize?: (bytes: number) => void,
): Row[] {
  const rows: Row[] = [];
  for (const key of [...image.entries.record.keys()].sort()) {
    const slot = image.entries.record.get(key);
    if (slot === undefined || "deleted" in slot) continue;
    if (!recordNumber(key)) throw store.unavailable();
    const value = store.readV3Value(db, image, "record", key);
    if (value === undefined) continue;
    if (!isObject(value) || slot.revision === undefined) throw invalid();
    const id = `work-${key.slice(1)}`;
    const size =
      "length" in slot
        ? slot.length
        : encoder.encode(canonicalJson(value)).length;
    if (!("length" in slot)) onInlineSize?.(size);
    rows.push({
      id,
      key,
      numericId: Number(key.slice(1)),
      revision: slot.revision,
      value,
      stored: storedOf(id, value),
      size,
      updatedAt: undefined,
    });
  }
  return rows;
}

function leaseOfV3(
  db: SqlDatabase,
  image: store.V3Image,
  id: string,
): Record<string, unknown> | undefined {
  const subject = `issue:${id}`;
  const lease = store.readV3Value(db, image, "lease", subject);
  if (lease !== undefined && (!isObject(lease) || lease.subject !== subject))
    throw invalid();
  return isObject(lease) ? lease : undefined;
}

const rank = (order: readonly string[], issue: Stored): number => {
  const at = order.findIndex((label) => issue.labels.includes(label));
  return at === -1 ? order.length : at;
};

type IndexedRow = {
  id: string;
  key: string;
  numericId: number;
  revision: number;
  stored: Stored;
  size: number;
  updatedAt: string | undefined;
};

const encodeCursor = (
  row: IndexedRow,
  order: ListOrder,
  updatedAt: number,
): string =>
  order === "updated"
    ? `u:${updatedAt}:${row.numericId}`
    : `i:${row.numericId}`;

function decodeCursor(after: string, order: ListOrder): Cursor | undefined {
  if (after.length > 256) return undefined;
  const parts = after.split(":");
  const [tag, first, second] = parts;
  const updatedAt = order === "updated" ? Number(first) : 0;
  const id = Number(order === "updated" ? second : first);
  return parts.length === (order === "updated" ? 3 : 2) &&
    tag === (order === "updated" ? "u" : "i") &&
    Number.isSafeInteger(updatedAt) &&
    Number.isSafeInteger(id) &&
    id >= 1
    ? order === "updated"
      ? { order, updatedAt, id }
      : { order, id }
    : undefined;
}

export function rowUpdatedAt(
  db: SqlDatabase,
  image: store.V3Image,
  row: Row,
): string {
  if (row.updatedAt !== undefined) return row.updatedAt;
  const updatedAt = updatedAtOf(db, image, row.key, row.revision, row.value);
  if (typeof updatedAt !== "string") throw invalid();
  row.updatedAt = updatedAt;
  return updatedAt;
}

function indexedUpdatedAt(
  db: SqlDatabase,
  image: store.V3Image,
  row: IndexedRow,
): string {
  if (row.updatedAt !== undefined) return row.updatedAt;
  const fromSlot = image.entries.record.get(row.key)?.updatedAt;
  let updatedAt: unknown;
  if (fromSlot !== undefined) {
    updatedAt = fromSlot;
  } else if (row.revision === 1) {
    updatedAt = row.stored.createdAt;
  } else {
    const touch = touches(db, image).get(row.key);
    if (touch?.revision !== row.revision) throw store.unavailable();
    updatedAt = touch.updatedAt;
  }
  if (typeof updatedAt !== "string") throw invalid();
  row.updatedAt = updatedAt;
  return updatedAt;
}

interface StampedRow {
  readonly row: IndexedRow;
  readonly at: number;
}
interface UpdatedOrder {
  readonly rows: readonly StampedRow[];
  readonly hasInvalid: boolean;
}
interface IssueReadIndex {
  readonly stamp: ImageStamp;
  readonly rows: readonly IndexedRow[];
  readonly statusById: ReadonlyMap<string, string>;
  openRows?: readonly IndexedRow[];
  byId?: readonly IndexedRow[];
  openById?: readonly IndexedRow[];
  byUpdated?: UpdatedOrder;
  openByUpdated?: UpdatedOrder;
}

const issueReadIndexes = createBoundedImageCache<IssueReadIndex>(
  READ_INDEX_CACHE_BUDGET_BYTES,
);

function issueIndexBytes(rows: readonly IndexedRow[]): number {
  let bytes = 256 + rows.length * 440;
  for (const row of rows) {
    for (const label of row.stored.labels) bytes += 32 + label.length * 2;
    for (const dep of row.stored.dependsOn) bytes += 32 + dep.length * 2;
  }
  return bytes;
}

function scanIndexedRows(db: SqlDatabase, image: store.V3Image): IndexedRow[] {
  const rows: IndexedRow[] = [];
  for (const key of [...image.entries.record.keys()].sort()) {
    const slot = image.entries.record.get(key);
    if (slot === undefined || "deleted" in slot) continue;
    if (!recordNumber(key)) throw store.unavailable();
    const value = store.readV3Value(db, image, "record", key);
    if (value === undefined) continue;
    if (!isObject(value) || slot.revision === undefined) throw invalid();
    const id = `work-${key.slice(1)}`;
    const size =
      "length" in slot
        ? slot.length
        : encoder.encode(canonicalJson(value)).length;
    rows.push({
      id,
      key,
      numericId: Number(key.slice(1)),
      revision: slot.revision,
      stored: storedOf(id, value),
      size,
      updatedAt: undefined,
    });
  }
  return rows;
}

function issueReadIndex(db: SqlDatabase, image: store.V3Image): IssueReadIndex {
  const cacheable = canUseCache(image);
  const existing = cacheable ? issueReadIndexes.get(image) : undefined;
  if (existing !== undefined && sameStamp(existing.stamp, image))
    return existing;
  const rows = scanIndexedRows(db, image);
  const statusById = new Map(rows.map((row) => [row.id, row.stored.status]));
  const built: IssueReadIndex = { stamp: stampOf(image), rows, statusById };
  if (cacheable) issueReadIndexes.set(image, built, issueIndexBytes(rows));
  return built;
}

export function issueReadIndexCacheStats(): {
  readonly bytes: number;
  readonly count: number;
  readonly budgetBytes: number;
} {
  return {
    bytes: issueReadIndexes.bytes(),
    count: issueReadIndexes.count(),
    budgetBytes: READ_INDEX_CACHE_BUDGET_BYTES,
  };
}

function openRowsOf(index: IssueReadIndex): readonly IndexedRow[] {
  return (index.openRows ??= index.rows.filter(
    (row) => row.stored.status === "open",
  ));
}

function byIdOf(
  index: IssueReadIndex,
  onlyOpen: boolean,
): readonly IndexedRow[] {
  if (onlyOpen)
    return (index.openById ??= openRowsOf(index).toSorted(
      (a, b) => a.numericId - b.numericId,
    ));
  return (index.byId ??= index.rows.toSorted(
    (a, b) => a.numericId - b.numericId,
  ));
}

function buildUpdatedOrder(
  db: SqlDatabase,
  image: store.V3Image,
  source: readonly IndexedRow[],
): UpdatedOrder {
  const stamped: StampedRow[] = [];
  for (const row of source) {
    let at: number;
    try {
      at = Date.parse(indexedUpdatedAt(db, image, row));
    } catch {
      return { rows: [], hasInvalid: true };
    }
    if (!Number.isFinite(at)) return { rows: [], hasInvalid: true };
    stamped.push({ row, at });
  }
  stamped.sort((a, b) => b.at - a.at || b.row.numericId - a.row.numericId);
  return { rows: stamped, hasInvalid: false };
}

function byUpdatedOf(
  db: SqlDatabase,
  image: store.V3Image,
  index: IssueReadIndex,
  onlyOpen: boolean,
): UpdatedOrder {
  if (onlyOpen)
    return (index.openByUpdated ??= buildUpdatedOrder(
      db,
      image,
      openRowsOf(index),
    ));
  return (index.byUpdated ??= buildUpdatedOrder(db, image, index.rows));
}

function firstAfterId(sorted: readonly IndexedRow[], id: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (sorted[mid]!.numericId <= id) low = mid + 1;
    else high = mid;
  }
  return low;
}

function firstAfterUpdated(
  sorted: readonly StampedRow[],
  updatedAt: number,
  id: number,
): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const item = sorted[mid]!;
    if (
      item.at > updatedAt ||
      (item.at === updatedAt && item.row.numericId >= id)
    )
      low = mid + 1;
    else high = mid;
  }
  return low;
}

function list(
  db: SqlDatabase,
  image: store.V3Image,
  input: unknown,
  now: number,
  prefix: string,
  mode?: "blocked" | "stale",
  forceReady = false,
  includeLeaseState = false,
): { items: TrackerItem[]; truncated: boolean; next?: string } {
  configured(prefix);
  if (!isObject(input)) throw fail("INPUT_INVALID", "Invalid issue list input");
  const { order, after, ...coreInput } = input;
  if (
    (order !== undefined && order !== "updated" && order !== "id") ||
    (after !== undefined &&
      (typeof after !== "string" || (order !== "updated" && order !== "id")))
  )
    throw fail("INPUT_INVALID", "Invalid issue list input");
  if (schemas().validate("#", coreInput).length > 0)
    throw fail("INPUT_INVALID", "Invalid issue list input");
  const listOrder = order;
  const cursor =
    after !== undefined && listOrder !== undefined
      ? decodeCursor(after, listOrder)
      : undefined;
  if (after !== undefined && cursor === undefined)
    throw fail("INPUT_INVALID", "Invalid issue list input");
  const { limit = 1000, label = [], labels = [], ...by } = coreInput as Input;
  const parent =
    by.parent === undefined || by.parent === "none"
      ? undefined
      : storedId(by.parent, prefix, minted(image));
  const since = by.createdSince === undefined ? 0 : Date.parse(by.createdSince);
  const index = issueReadIndex(db, image);
  const statusById = index.statusById;
  const closed = (dep: string) => statusById.get(dep) === "closed";
  const leases = new Map<string, Record<string, unknown> | undefined>();
  const lease = (id: string) => {
    if (!leases.has(id)) leases.set(id, leaseOfV3(db, image, id));
    return leases.get(id);
  };
  const wanted = [...labels, ...label];
  const onlyReady = mode === undefined && (forceReady || by.ready === true);
  const fromInput = mode === undefined && !forceReady;
  const wantBlocked = mode === "blocked" || (fromInput && by.blocked === true);
  const wantStale = mode === "stale" || (fromInput && by.stale === true);
  const inMode = (
    id: string,
    v: Stored,
    kind: "blocked" | "stale",
  ): boolean => {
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
  const matches = (row: IndexedRow): boolean => {
    const { id, stored: v } = row;
    return (
      (by.parent === undefined || v.parent === parent) &&
      (by.kind === undefined || v.kind === by.kind) &&
      wanted.every((name) => v.labels.includes(name)) &&
      (by.status === undefined || v.status === by.status) &&
      (by.createdSince === undefined || Date.parse(v.createdAt) >= since) &&
      (!wantBlocked || inMode(id, v, "blocked")) &&
      (!wantStale || inMode(id, v, "stale")) &&
      (!onlyReady ||
        (v.status === "open" &&
          v.dependsOn.every(closed) &&
          !holdsLease(lease(id), now)))
    );
  };
  const onlyOpen =
    onlyReady || wantBlocked || wantStale || by.status === "open";
  const labelOrder = CLOUD_LABEL_ORDER;
  const ranked = (() => {
    if (listOrder === "updated") {
      const ordered = byUpdatedOf(db, image, index, onlyOpen);
      if (!ordered.hasInvalid) {
        const start =
          cursor?.order === "updated"
            ? firstAfterUpdated(ordered.rows, cursor.updatedAt, cursor.id)
            : 0;
        const picked: IndexedRow[] = [];
        for (let i = start; i < ordered.rows.length; i++) {
          const row = ordered.rows[i]!.row;
          if (!matches(row)) continue;
          picked.push(row);
          if (picked.length > limit) break;
        }
        return picked;
      }
      const source = onlyOpen ? openRowsOf(index) : index.rows;
      const stamped = source.filter(matches).map((row) => {
        const at = Date.parse(indexedUpdatedAt(db, image, row));
        if (!Number.isFinite(at)) throw invalid();
        return { row, at };
      });
      stamped.sort((a, b) => b.at - a.at || b.row.numericId - a.row.numericId);
      const positioned =
        cursor?.order === "updated"
          ? stamped.filter(
              ({ row, at }) =>
                at < cursor.updatedAt ||
                (at === cursor.updatedAt && row.numericId < cursor.id),
            )
          : stamped;
      return positioned.map(({ row }) => row);
    }
    if (listOrder === "id") {
      const sorted = byIdOf(index, onlyOpen);
      const start =
        cursor?.order === "id" ? firstAfterId(sorted, cursor.id) : 0;
      const picked: IndexedRow[] = [];
      for (let i = start; i < sorted.length; i++) {
        const row = sorted[i]!;
        if (!matches(row)) continue;
        picked.push(row);
        if (picked.length > limit) break;
      }
      return picked;
    }
    const source = onlyOpen ? openRowsOf(index) : index.rows;
    const picked: IndexedRow[] = [];
    for (const row of source) {
      if (!matches(row)) continue;
      picked.push(row);
      if (labelOrder.length === 0 && picked.length > limit) break;
    }
    return labelOrder.length === 0
      ? picked
      : picked.toSorted(
          (a, b) => rank(labelOrder, a.stored) - rank(labelOrder, b.stored),
        );
  })();
  const page = ranked.slice(0, limit);
  if (page.reduce((sum, row) => sum + row.size, 0) > MAX_SCAN_BYTES)
    throw fail("UNAVAILABLE", "Issue list is over its read budget");
  const truncated = ranked.length > limit;
  const last = page.at(-1);
  const next =
    truncated && listOrder !== undefined && last !== undefined
      ? encodeCursor(
          last,
          listOrder,
          listOrder === "updated"
            ? Date.parse(indexedUpdatedAt(db, image, last))
            : 0,
        )
      : undefined;
  return {
    items: page.map((row) => {
      const value = store.readV3Value(db, image, "record", row.key);
      if (!isObject(value)) throw invalid();
      const record = {
        namespace: "forge/work",
        key: `issue:${row.id}`,
        value,
        revision: row.revision,
        updatedAt: indexedUpdatedAt(db, image, row),
      };
      const itemLease = lease(row.id);
      const item = shownItem(record, row.id, itemLease, now, prefix);
      if (!includeLeaseState) return item;
      const state = leaseStateOf(itemLease, now);
      return state === undefined || state.released === true
        ? item
        : {
            ...item,
            leaseState: {
              holder: state.holder,
              expiresAt: state.expiresAt,
              expired: state.expired,
            },
          };
    }),
    truncated,
    ...(next === undefined ? {} : { next }),
  };
}

export function listV3Issues(
  db: SqlDatabase,
  image: store.V3Image,
  input: unknown,
  now: number,
  prefix: string,
) {
  return list(db, image, input, now, prefix);
}

export function readyV3Issues(
  db: SqlDatabase,
  image: store.V3Image,
  input: unknown,
  now: number,
  prefix: string,
) {
  return list(db, image, input, now, prefix, undefined, true);
}

export function blockedV3Issues(
  db: SqlDatabase,
  image: store.V3Image,
  input: unknown,
  now: number,
  prefix: string,
) {
  return list(db, image, input, now, prefix, "blocked");
}

export function staleV3Issues(
  db: SqlDatabase,
  image: store.V3Image,
  input: unknown,
  now: number,
  prefix: string,
) {
  return list(db, image, input, now, prefix, "stale");
}

const MCP_SHOW_COMMENTS = 20;
const MCP_SHOW_COMMENT_BYTES = 262_144;

function leaseStateOf(
  lease: Record<string, unknown> | undefined,
  now: number,
):
  | {
      readonly holder: unknown;
      readonly generation: unknown;
      readonly expiresAt: unknown;
      readonly releasedAt?: unknown;
      readonly released: boolean;
      readonly expired: boolean;
    }
  | undefined {
  if (lease === undefined) return undefined;
  holdsLease(lease, now);
  const released = lease.releasedAt !== undefined;
  return {
    holder: lease.holder,
    generation: lease.generation,
    expiresAt: lease.expiresAt,
    ...(released ? { releasedAt: lease.releasedAt } : {}),
    released,
    expired: !released && Date.parse(String(lease.expiresAt)) <= now,
  };
}

export function showMcpV3Issue(
  db: SqlDatabase,
  image: store.V3Image,
  input: unknown,
  now: number,
  prefix: string,
) {
  const {
    item,
    id,
    lease: rawLease,
  } = showV3IssueWithLease(db, image, input, now, prefix);
  const number = id.slice(5);
  const all = commentNumbers(image, number);
  const newest: Record<string, unknown>[] = [];
  let bytes = 0;
  for (const commentNumber of all.toReversed()) {
    if (newest.length === MCP_SHOW_COMMENTS) break;
    const stored = loadComment(db, image, number, commentNumber);
    const entry = {
      commentId: `comment:${id}:${commentNumber}`,
      body: stored.body,
      updatedAt: stored.updatedAt,
      ...(stored.updatedBy === undefined
        ? {}
        : { updatedBy: stored.updatedBy }),
    };
    bytes += encoder.encode(JSON.stringify(entry)).length;
    if (bytes > MCP_SHOW_COMMENT_BYTES) break;
    newest.push(entry);
  }
  const lease = leaseStateOf(rawLease, now);
  return {
    ...item,
    body: typeof item.body === "string" ? item.body : "",
    comments: {
      items: newest.toReversed(),
      total: all.length,
      truncated: newest.length < all.length,
    },
    ...(lease === undefined ? {} : { leaseState: lease }),
  };
}

export function listMcpV3Issues(
  db: SqlDatabase,
  image: store.V3Image,
  input: unknown,
  now: number,
  prefix: string,
) {
  return list(
    db,
    image,
    isObject(input) ? { order: "updated", limit: 50, ...input } : input,
    now,
    prefix,
    undefined,
    false,
    true,
  );
}
