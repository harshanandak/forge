import { isObject } from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { fail, shownId, storedId } from "./issue-read.ts";
import {
  NO_REVISION,
  headSlotKey,
  headSlotValid,
  type HeadValue,
} from "./v3-issue-head.ts";
import { minted } from "./v3-refusals.ts";
import * as store from "./v3-store.ts";

export function readIssueHead(
  db: SqlDatabase,
  image: store.V3Image,
  number: string,
): HeadValue | undefined {
  const key = headSlotKey(number);
  const value = store.readV3Value(db, image, "issuehead", key);
  if (value === undefined) return undefined;
  if (!isObject(value) || !headSlotValid(key, value)) throw store.unavailable();
  return value;
}

export function showV3IssueHead(
  db: SqlDatabase,
  image: store.V3Image,
  input: unknown,
  _now: number,
  prefix: string,
) {
  if (
    !isObject(input) ||
    Object.keys(input).some((key) => key !== "id") ||
    typeof input.id !== "string"
  )
    throw fail("INPUT_INVALID", "input must be { id }");
  const id = storedId(input.id, prefix, minted(image));
  const number = id.slice(5);
  if (image.load("record", `r${number}`) === undefined)
    throw fail("NOT_FOUND", "Issue was not found");
  const head = readIssueHead(db, image, number);
  const shown = shownId(id, prefix);
  return head === undefined
    ? { id: shown, revision: NO_REVISION }
    : { ...head, id: shown };
}
