import { isObject } from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { fail, MAX_SHOW_RESPONSE_BYTES } from "./issue-read.ts";
import { MAX_SCAN_ROWS } from "./issue-list.ts";
import {
  decisionId,
  memorySlotValid,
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

function notes(db: SqlDatabase, image: store.V3Image): NoteValue[] {
  const out: NoteValue[] = [];
  for (const key of image.entries.memory.keys()) {
    if (!key.startsWith("note-")) continue;
    const value = store.readV3Value(db, image, "memory", key);
    if (value === undefined || !isObject(value) || !memorySlotValid(key, value))
      throw store.unavailable();
    out.push(value as unknown as NoteValue);
  }
  if (out.length > MAX_SCAN_ROWS)
    throw fail("UNAVAILABLE", "Memory search is over its read budget");
  return out;
}

const terms = (query: string): string[] => [
  ...new Set(
    query
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((term) => term.length > 1),
  ),
];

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
  const hits = notes(db, image)
    .filter(
      (note) =>
        (scope === undefined || note.scope === scope) &&
        (tag === undefined || note.tags.includes(tag)),
    )
    .map((note) => {
      const haystack = [note.text, note.scope ?? "", ...note.tags]
        .join(" ")
        .toLowerCase();
      const score = wanted.filter((term) => haystack.includes(term)).length;
      return { note, score };
    })
    .filter(({ score }) => score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        (noteNumber(b.note.id) ?? 0) - (noteNumber(a.note.id) ?? 0),
    );
  const page = hits.slice(0, limit);
  const result = {
    hits: page.map(({ note, score }) => ({ ...note, score })),
    truncated: hits.length > limit,
  };
  if (
    new TextEncoder().encode(JSON.stringify(result)).length >
    MAX_SHOW_RESPONSE_BYTES
  )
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
const MEMORY_SCOPE = /^[a-z0-9][a-z0-9._:/-]*$/;
const MEMORY_TAG = /^[a-z0-9][a-z0-9._:-]*$/;

const memoryListCursor = (number: number): string => `n:${number}`;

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
  const keys: { readonly number: number; readonly key: string }[] = [];
  for (const key of image.entries.memory.keys()) {
    if (!key.startsWith("note-")) continue;
    const number = Number(key.slice("note-".length));
    if (!Number.isSafeInteger(number) || number < 1 || key !== `note-${number}`)
      throw store.unavailable();
    keys.push({ number, key });
  }
  if (keys.length > MAX_SCAN_ROWS)
    throw fail("UNAVAILABLE", "Memory list is over its read budget");
  keys.sort((a, b) => b.number - a.number);
  const page: { readonly number: number; readonly note: NoteValue }[] = [];
  let bytes = 64;
  let truncated = false;
  for (const row of keys) {
    if (cursor !== undefined && row.number >= cursor) continue;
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
    )
      continue;
    if (page.length >= limit) {
      truncated = true;
      break;
    }
    const size = new TextEncoder().encode(JSON.stringify(note)).length + 1;
    if (page.length > 0 && bytes + size > MAX_SHOW_RESPONSE_BYTES - 4096) {
      truncated = true;
      break;
    }
    page.push({ number: row.number, note });
    bytes += size;
  }
  const last = page.at(-1);
  const result = {
    truncated,
    ...(truncated && last !== undefined
      ? { next: memoryListCursor(last.number) }
      : {}),
    notes: page.map(({ note }) => note),
  };
  if (
    new TextEncoder().encode(JSON.stringify(result)).length >
    MAX_SHOW_RESPONSE_BYTES
  )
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
  const keys: { readonly number: number; readonly key: string }[] = [];
  for (const key of image.entries.memory.keys()) {
    if (!key.startsWith("decision-")) continue;
    const number = Number(key.slice("decision-".length));
    if (
      !Number.isSafeInteger(number) ||
      number < 1 ||
      key !== `decision-${number}`
    )
      throw store.unavailable();
    if (newest ? after === 0 || number < after : number > after)
      keys.push({ number, key });
  }
  keys.sort((a, b) => (newest ? b.number - a.number : a.number - b.number));
  const page: DecisionValue[] = [];
  let bytes = 64;
  let truncated = false;
  for (const { key } of keys) {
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
      new TextEncoder().encode(JSON.stringify({ ...decision, revision: 1 }))
        .length + 1;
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
    decisions: page.map((decision) => ({ ...decision, revision: 1 })),
  };
  if (
    new TextEncoder().encode(JSON.stringify(result)).length >
    MAX_SHOW_RESPONSE_BYTES
  )
    throw fail("UNAVAILABLE", "Decision list is over its read budget");
  return result;
}

const decisionNumber = (id: string): number | undefined => {
  if (!/^ADR-[0-9]{3,16}$/.test(id)) return undefined;
  const number = Number(id.slice("ADR-".length));
  return Number.isSafeInteger(number) &&
    number >= 1 &&
    decisionId(number) === id
    ? number
    : undefined;
};

export function showV3Decision(
  db: SqlDatabase,
  image: store.V3Image,
  input: unknown,
) {
  const id = isObject(input) ? input.id : undefined;
  const number = typeof id === "string" ? decisionNumber(id) : undefined;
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
  return { ...(value as unknown as DecisionValue), revision: 1 };
}
