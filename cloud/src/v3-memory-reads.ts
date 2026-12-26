import { isObject } from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { fail, MAX_SHOW_RESPONSE_BYTES } from "./issue-read.ts";
import { MAX_SCAN_ROWS } from "./issue-list.ts";
import {
  decisionNumber,
  decisionRevision,
  memorySlotValid,
  SCOPE as MEMORY_SCOPE,
  TAG as MEMORY_TAG,
  type DecisionValue,
  type NoteValue,
} from "./v3-memory.ts";
import * as store from "./v3-store.ts";

const noteNumber = (id: string): number | undefined => {
  const match =
    /^(?:(?:device|project\/[0-9a-f]{16})\/)?note-([0-9]{1,9})$/.exec(id);
  if (match === null) return undefined;
  const number = Number(match[1]);
  return Number.isSafeInteger(number) && number >= 1 ? number : undefined;
};

const encoder = new TextEncoder();

interface MemoryStamp {
  readonly root: store.V3Image["root"];
  readonly head: number;
  readonly memorySize: number;
  readonly eventWatermark: number;
  readonly tailBytes: number;
}
function canUseMemoryCache(image: store.V3Image): boolean {
  return !image.stale && image.staged.length === 0;
}
function memoryStampOf(image: store.V3Image): MemoryStamp {
  return {
    root: image.root,
    head: image.head,
    memorySize: image.entries.memory.size,
    eventWatermark: image.eventWatermark,
    tailBytes: image.tailBytes,
  };
}
function sameMemoryStamp(stamp: MemoryStamp, image: store.V3Image): boolean {
  return (
    stamp.root === image.root &&
    stamp.head === image.head &&
    stamp.memorySize === image.entries.memory.size &&
    stamp.eventWatermark === image.eventWatermark &&
    stamp.tailBytes === image.tailBytes
  );
}

const MEMORY_INDEX_CACHE_BUDGET_BYTES = 8 * 1024 * 1024;
const MEMORY_KEY_CACHE_BUDGET_BYTES = 2 * 1024 * 1024;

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

interface NumberedKey {
  readonly number: number;
  readonly key: string;
}
interface MemoryKeyIndex {
  readonly stamp: MemoryStamp;
  noteKeysDesc?: readonly NumberedKey[];
  decisionKeysAsc?: readonly NumberedKey[];
}
interface IndexedNoteMeta {
  readonly key: string;
  readonly scope: string | undefined;
  readonly tags: readonly string[];
}
interface MemorySearchIndex {
  readonly stamp: MemoryStamp;
  readonly entries: readonly IndexedNoteMeta[];
  readonly postings: ReadonlyMap<string, Int32Array>;
}

const memoryKeyIndexes = createBoundedImageCache<MemoryKeyIndex>(
  MEMORY_KEY_CACHE_BUDGET_BYTES,
);
const memorySearchIndexes = createBoundedImageCache<MemorySearchIndex>(
  MEMORY_INDEX_CACHE_BUDGET_BYTES,
);

function memoryKeyIndex(image: store.V3Image): MemoryKeyIndex {
  const cacheable = canUseMemoryCache(image);
  const existing = cacheable ? memoryKeyIndexes.get(image) : undefined;
  if (existing !== undefined && sameMemoryStamp(existing.stamp, image))
    return existing;
  const created: MemoryKeyIndex = { stamp: memoryStampOf(image) };
  if (cacheable) {
    memoryKeyIndexes.set(image, created, 128 + image.entries.memory.size * 80);
  }
  return created;
}

function noteKeysDescOf(image: store.V3Image): readonly NumberedKey[] {
  const index = memoryKeyIndex(image);
  if (index.noteKeysDesc !== undefined) return index.noteKeysDesc;
  const keys: NumberedKey[] = [];
  for (const key of image.entries.memory.keys()) {
    if (!key.startsWith("note-")) continue;
    const number = noteNumber(key);
    if (number === undefined) throw store.unavailable();
    keys.push({ number, key });
  }
  keys.sort((a, b) => b.number - a.number);
  return (index.noteKeysDesc = keys);
}

function decisionKeysAscOf(image: store.V3Image): readonly NumberedKey[] {
  const index = memoryKeyIndex(image);
  if (index.decisionKeysAsc !== undefined) return index.decisionKeysAsc;
  const keys: NumberedKey[] = [];
  for (const key of image.entries.memory.keys()) {
    if (!key.startsWith("decision-")) continue;
    const number = Number(key.slice("decision-".length));
    if (
      !Number.isSafeInteger(number) ||
      number < 1 ||
      key !== `decision-${number}`
    )
      throw store.unavailable();
    keys.push({ number, key });
  }
  keys.sort((a, b) => a.number - b.number);
  return (index.decisionKeysAsc = keys);
}

function firstLessDesc(keys: readonly NumberedKey[], cursor: number): number {
  let low = 0;
  let high = keys.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (keys[mid]!.number >= cursor) low = mid + 1;
    else high = mid;
  }
  return low;
}

function firstGreaterAsc(keys: readonly NumberedKey[], after: number): number {
  let low = 0;
  let high = keys.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (keys[mid]!.number <= after) low = mid + 1;
    else high = mid;
  }
  return low;
}

function firstAtOrAboveAsc(
  keys: readonly NumberedKey[],
  limit: number,
): number {
  let low = 0;
  let high = keys.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (keys[mid]!.number < limit) low = mid + 1;
    else high = mid;
  }
  return low;
}

function indexFieldBigrams(
  text: string,
  seen: Set<string>,
  lists: Map<string, number[]>,
  docIndex: number,
): void {
  const words = text.toLowerCase().split(/[^\p{L}\p{N}]+/u);
  for (const word of words) {
    if (word.length < 2) continue;
    for (let j = 0; j + 1 < word.length; j++) {
      const gram = word.slice(j, j + 2);
      if (seen.has(gram)) continue;
      seen.add(gram);
      const list = lists.get(gram);
      if (list === undefined) lists.set(gram, [docIndex]);
      else list.push(docIndex);
    }
  }
}

function readCheckedNote(
  db: SqlDatabase,
  image: store.V3Image,
  key: string,
): NoteValue {
  const value = store.readV3Value(db, image, "memory", key);
  if (value === undefined || !isObject(value) || !memorySlotValid(key, value))
    throw store.unavailable();
  return value as unknown as NoteValue;
}

function buildMemorySearchIndex(
  db: SqlDatabase,
  image: store.V3Image,
): { readonly index: MemorySearchIndex; readonly bytes: number } {
  const raw: { key: string; note: NoteValue; number: number }[] = [];
  for (const key of image.entries.memory.keys()) {
    if (!key.startsWith("note-")) continue;
    const note = readCheckedNote(db, image, key);
    raw.push({ key, note, number: noteNumber(note.id) ?? 0 });
  }
  if (raw.length > MAX_SCAN_ROWS)
    throw fail("UNAVAILABLE", "Memory search is over its read budget");
  raw.sort((a, b) => b.number - a.number);
  const entries: IndexedNoteMeta[] = [];
  const lists = new Map<string, number[]>();
  const seen = new Set<string>();
  let entryBytes = 256 + raw.length * 144;
  for (let i = 0; i < raw.length; i++) {
    const { key, note } = raw[i]!;
    entries.push({ key, scope: note.scope, tags: note.tags });
    entryBytes += key.length * 2 + (note.scope?.length ?? 0) * 2;
    seen.clear();
    indexFieldBigrams(note.text, seen, lists, i);
    if (note.scope !== undefined) indexFieldBigrams(note.scope, seen, lists, i);
    for (const tag of note.tags) {
      entryBytes += 32 + tag.length * 2;
      indexFieldBigrams(tag, seen, lists, i);
    }
  }
  const postings = new Map<string, Int32Array>();
  let postingBytes = lists.size * 96;
  for (const [gram, indices] of lists) {
    const packed = Int32Array.from(indices);
    postings.set(gram, packed);
    postingBytes += packed.byteLength;
  }
  return {
    index: { stamp: memoryStampOf(image), entries, postings },
    bytes: entryBytes + postingBytes,
  };
}

function memorySearchIndex(
  db: SqlDatabase,
  image: store.V3Image,
): MemorySearchIndex {
  const cacheable = canUseMemoryCache(image);
  const existing = cacheable ? memorySearchIndexes.get(image) : undefined;
  if (existing !== undefined && sameMemoryStamp(existing.stamp, image))
    return existing;
  const { index, bytes } = buildMemorySearchIndex(db, image);
  if (cacheable) memorySearchIndexes.set(image, index, bytes);
  return index;
}

export function memorySearchIndexCacheStats(): {
  readonly bytes: number;
  readonly count: number;
  readonly budgetBytes: number;
} {
  return {
    bytes: memorySearchIndexes.bytes(),
    count: memorySearchIndexes.count(),
    budgetBytes: MEMORY_INDEX_CACHE_BUDGET_BYTES,
  };
}

const terms = (query: string): string[] => [
  ...new Set(
    query
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((term) => term.length > 1),
  ),
];

function noteMatchesTerm(note: NoteValue, term: string): boolean {
  if (note.text.toLowerCase().includes(term)) return true;
  if (note.scope !== undefined && note.scope.toLowerCase().includes(term))
    return true;
  return note.tags.some((t) => t.toLowerCase().includes(term));
}

export function searchV3Notes(
  db: SqlDatabase,
  image: store.V3Image,
  input: unknown,
) {
  if (!isObject(input))
    throw fail("INPUT_INVALID", "Invalid memory search input");
  const query = input.query;
  const limit = input.limit === undefined ? 10 : input.limit;
  if (
    typeof query !== "string" ||
    [...query].length < 1 ||
    [...query].length > 500 ||
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 50 ||
    (input.scope !== undefined && typeof input.scope !== "string") ||
    (input.tag !== undefined && typeof input.tag !== "string") ||
    Object.keys(input).some(
      (key) => !["query", "limit", "scope", "tag"].includes(key),
    )
  )
    throw fail("INPUT_INVALID", "Invalid memory search input");
  const wanted = terms(query);
  const scope = input.scope;
  const tag = input.tag;
  const index = memorySearchIndex(db, image);
  const scores = new Map<number, number>();
  const loaded = new Map<number, NoteValue>();
  const loadNote = (idx: number): NoteValue => {
    let note = loaded.get(idx);
    if (note === undefined) {
      note = readCheckedNote(db, image, index.entries[idx]!.key);
      loaded.set(idx, note);
    }
    return note;
  };
  for (const term of wanted) {
    let best: Int32Array | undefined;
    for (let j = 0; j + 1 < term.length; j++) {
      const list = index.postings.get(term.slice(j, j + 2));
      if (list === undefined) {
        best = undefined;
        break;
      }
      if (best === undefined || list.length < best.length) best = list;
    }
    if (best === undefined) continue;
    for (let k = 0; k < best.length; k++) {
      const idx = best[k]!;
      const entry = index.entries[idx]!;
      if (
        (scope !== undefined && entry.scope !== scope) ||
        (tag !== undefined && !entry.tags.includes(tag))
      )
        continue;
      if (!noteMatchesTerm(loadNote(idx), term)) continue;
      scores.set(idx, (scores.get(idx) ?? 0) + 1);
    }
  }
  const ranked = [...scores.entries()].sort(
    (a, b) => b[1] - a[1] || a[0] - b[0],
  );
  const page = ranked.slice(0, limit);
  const result = {
    hits: page.map(([idx, score]) => ({ ...loadNote(idx), score })),
    truncated: ranked.length > limit,
  };
  if (encoder.encode(JSON.stringify(result)).length > MAX_SHOW_RESPONSE_BYTES)
    throw fail("UNAVAILABLE", "Memory search is over its read budget");
  return result;
}

export function showV3Note(
  db: SqlDatabase,
  image: store.V3Image,
  input: unknown,
) {
  if (
    !isObject(input) ||
    Object.keys(input).length !== 1 ||
    typeof input.id !== "string" ||
    noteNumber(input.id) === undefined
  )
    throw fail("INPUT_INVALID", "input must be { id } with a valid note id");
  const key = `note-${noteNumber(input.id)}`;
  const value = store.readV3Value(db, image, "memory", key);
  if (value === undefined) throw fail("NOT_FOUND", "Note was not found");
  if (!isObject(value) || !memorySlotValid(key, value))
    throw store.unavailable();
  return value as unknown as NoteValue;
}

const MEMORY_LIST_PAGE = 1000;

function decodeMemoryListCursor(after: string): number | undefined {
  if (after.length > 256) return undefined;
  const parts = after.split(":");
  const number = Number(parts[1]);
  return parts.length === 2 &&
    parts[0] === "n" &&
    parts[1] === String(number) &&
    Number.isSafeInteger(number) &&
    number >= 1
    ? number
    : undefined;
}

export function listV3Notes(
  db: SqlDatabase,
  image: store.V3Image,
  input: unknown,
) {
  if (!isObject(input))
    throw fail("INPUT_INVALID", "Invalid memory list input");
  const kind = input.kind;
  const scope = input.scope;
  const tag = input.tag;
  const after = input.after;
  const limit = input.limit === undefined ? MEMORY_LIST_PAGE : input.limit;
  const cursor =
    typeof after === "string" ? decodeMemoryListCursor(after) : undefined;
  if (
    (kind !== undefined && kind !== "note" && kind !== "brainstorm") ||
    (scope !== undefined &&
      (typeof scope !== "string" ||
        [...scope].length < 1 ||
        [...scope].length > 64 ||
        !MEMORY_SCOPE.test(scope))) ||
    (tag !== undefined &&
      (typeof tag !== "string" ||
        [...tag].length < 1 ||
        [...tag].length > 40 ||
        !MEMORY_TAG.test(tag))) ||
    (after !== undefined &&
      (typeof after !== "string" || cursor === undefined)) ||
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MEMORY_LIST_PAGE ||
    Object.keys(input).some(
      (key) => !["kind", "scope", "tag", "after", "limit"].includes(key),
    )
  )
    throw fail("INPUT_INVALID", "Invalid memory list input");
  const allKeys = noteKeysDescOf(image);
  const start = cursor === undefined ? 0 : firstLessDesc(allKeys, cursor);
  const remaining = allKeys.length - start;
  const end = start + Math.min(remaining, MAX_SCAN_ROWS);
  const page: NoteValue[] = [];
  let bytes = 64;
  let resume: number | undefined;
  let truncated = false;
  for (let i = start; i < end; i++) {
    const row = allKeys[i]!;
    const value = store.readV3Value(db, image, "memory", row.key);
    if (
      value === undefined ||
      !isObject(value) ||
      !memorySlotValid(row.key, value)
    )
      throw store.unavailable();
    const note = value as unknown as NoteValue;
    if (
      (kind !== undefined && note.kind !== kind) ||
      (scope !== undefined && note.scope !== scope) ||
      (tag !== undefined && !note.tags.includes(tag))
    ) {
      resume = row.number;
      continue;
    }
    if (page.length >= limit) {
      truncated = true;
      break;
    }
    const size = encoder.encode(JSON.stringify(note)).length + 1;
    if (page.length > 0 && bytes + size > MAX_SHOW_RESPONSE_BYTES - 4096) {
      truncated = true;
      break;
    }
    page.push(note);
    bytes += size;
    resume = row.number;
  }
  if (remaining > MAX_SCAN_ROWS) truncated = true;
  const result = {
    truncated,
    ...(truncated && resume !== undefined ? { next: `n:${resume}` } : {}),
    notes: page,
  };
  if (encoder.encode(JSON.stringify(result)).length > MAX_SHOW_RESPONSE_BYTES)
    throw fail("UNAVAILABLE", "Memory list is over its read budget");
  return result;
}

const DECISION_PAGE = 200;

export function listV3Decisions(
  db: SqlDatabase,
  image: store.V3Image,
  input: unknown,
) {
  if (!isObject(input))
    throw fail("INPUT_INVALID", "Invalid decision list input");
  const status = input.status;
  const after = input.after === undefined ? 0 : input.after;
  const limit = input.limit === undefined ? DECISION_PAGE : input.limit;
  const newest = input.order === "newest";
  if (
    (status !== undefined && status !== "proposed" && status !== "adopted") ||
    typeof after !== "number" ||
    !Number.isSafeInteger(after) ||
    after < 0 ||
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > DECISION_PAGE ||
    (input.order !== undefined && input.order !== "oldest" && !newest) ||
    Object.keys(input).some(
      (key) => !["status", "after", "limit", "order"].includes(key),
    )
  )
    throw fail("INPUT_INVALID", "Invalid decision list input");
  const allKeys = decisionKeysAscOf(image);
  const page: DecisionValue[] = [];
  let bytes = 64;
  let truncated = false;
  const step = newest ? -1 : 1;
  const start = newest
    ? (after === 0 ? allKeys.length : firstAtOrAboveAsc(allKeys, after)) - 1
    : firstGreaterAsc(allKeys, after);
  for (let i = start; newest ? i >= 0 : i < allKeys.length; i += step) {
    const { key } = allKeys[i]!;
    if (page.length >= limit) {
      truncated = true;
      break;
    }
    const value = store.readV3Value(db, image, "memory", key);
    if (value === undefined || !isObject(value) || !memorySlotValid(key, value))
      throw store.unavailable();
    const decision = value as unknown as DecisionValue;
    if (status !== undefined && decision.status !== status) continue;
    const size =
      encoder.encode(
        JSON.stringify({ ...decision, revision: decisionRevision(decision) }),
      ).length + 1;
    if (page.length > 0 && bytes + size > MAX_SHOW_RESPONSE_BYTES - 4096) {
      truncated = true;
      break;
    }
    page.push(decision);
    bytes += size;
  }
  const result = {
    truncated,
    ...(truncated && page.at(-1) ? { next: page.at(-1)!.number } : {}),
    decisions: page.map((decision) => ({
      ...decision,
      revision: decisionRevision(decision),
    })),
  };
  if (encoder.encode(JSON.stringify(result)).length > MAX_SHOW_RESPONSE_BYTES)
    throw fail("UNAVAILABLE", "Decision list is over its read budget");
  return result;
}

export function showV3Decision(
  db: SqlDatabase,
  image: store.V3Image,
  input: unknown,
) {
  const id = isObject(input) ? input.id : undefined;
  const number = decisionNumber(id);
  if (
    !isObject(input) ||
    Object.keys(input).length !== 1 ||
    number === undefined
  )
    throw fail(
      "INPUT_INVALID",
      "input must be { id } with a valid decision id",
    );
  const key = `decision-${number}`;
  const value = store.readV3Value(db, image, "memory", key);
  if (value === undefined) throw fail("NOT_FOUND", "Decision was not found");
  if (!isObject(value) || !memorySlotValid(key, value))
    throw store.unavailable();
  const decision = value as unknown as DecisionValue;
  return { ...decision, revision: decisionRevision(decision) };
}
