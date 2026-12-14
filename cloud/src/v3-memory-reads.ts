import { isObject } from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { fail, MAX_SHOW_RESPONSE_BYTES } from "./issue-read.ts";
import { MAX_SCAN_ROWS } from "./issue-list.ts";
import {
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
