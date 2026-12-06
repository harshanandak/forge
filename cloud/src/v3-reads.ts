import ItemRef from "../../src/blocks/work/schemas/ItemRef.json" with { type: "json" };
import { isObject } from "../../src/core/config/pointer.ts";
import type { TrackerItem } from "../../src/generated/types.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import {
  configured,
  fail,
  invalid,
  schemas,
  shownItem,
  storedId,
} from "./issue-read.ts";
import { noteTouch, type Touch } from "./v3-record-transitions.ts";
import { minted } from "./v3-refusals.ts";
import * as store from "./v3-store.ts";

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
  if (revision === 1) return value.createdAt;
  const touch = touches(db, image).get(key);
  if (touch?.revision !== revision) throw store.unavailable();
  return touch.updatedAt;
}

export function showV3Issue(
  db: SqlDatabase,
  image: store.V3Image,
  input: unknown,
  now: number,
  prefix: string,
): TrackerItem {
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
  const lease = store.readV3Value(db, image, "lease", subject);
  if (lease !== undefined && lease.subject !== subject) throw invalid();
  const record = {
    namespace: "forge/work",
    key: subject,
    value,
    revision,
    updatedAt: updatedAtOf(db, image, key, revision, value),
  };
  return shownItem(
    record,
    id,
    isObject(lease) ? lease : undefined,
    now,
    prefix,
  );
}
