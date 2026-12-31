import { hosted } from "./hosted-registration.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { isObject } from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { syncEpoch } from "./v3-push.ts";
import { recordNumber } from "./v3-record-transitions.ts";
import { readV3Value, unavailable, type V3Image } from "./v3-store.ts";

function invalid(): never {
  throw new ForgeFailure({
    code: "INPUT_INVALID",
    message: "Invalid inventory query",
    retry: "never",
  });
}
function encode(epoch: string, head: number, after: number) {
  return Buffer.from(JSON.stringify({ v: 1, epoch, head, after })).toString(
    "base64url",
  );
}
function position(raw: string | null, epoch: string, head: number) {
  if (raw === null) return 0;
  if (raw.length > 512 || !/^[A-Za-z0-9_-]+$/.test(raw)) invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString());
  } catch {
    invalid();
  }
  if (!isObject(parsed)) invalid();
  const { epoch: snapshot, head: version, after } = parsed;
  if (
    typeof snapshot !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(snapshot) ||
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    version < 0 ||
    typeof after !== "number" ||
    !Number.isSafeInteger(after) ||
    after < 1 ||
    encode(snapshot, version, after) !== raw
  )
    invalid();
  if (snapshot !== epoch || version !== head)
    throw new ForgeFailure({
      code: "STALE_SNAPSHOT",
      message: "Restart inventory from the first page",
      retry: "reconcile_first",
    });
  return after;
}
export function inventoryPageV3(
  db: SqlDatabase,
  image: V3Image,
  prefix: string,
  query: URLSearchParams,
) {
  if (!hosted.workRecords) throw unavailable();
  const raw = query.get("limit") ?? "200";
  const limit = Number(raw);
  if (
    !/^[1-9]\d{0,2}$/.test(raw) ||
    limit > 500 ||
    query.getAll("limit").length > 1 ||
    query.getAll("cursor").length > 1
  )
    invalid();
  const { head, recordFloor } = image;
  const epoch = syncEpoch(image.root);
  const after = position(query.get("cursor"), epoch, head);
  const records = image.entries.record;
  if (after && !records.has("r" + after)) invalid();
  const numbers = Array.from(records.keys(), recordNumber)
    .filter((n) => n > after)
    .sort((a, b) => a - b);
  const truncated = numbers.length > limit;
  const items = numbers.slice(0, limit).map((n) => {
    const key = "r" + n;
    const slot = records.get(key);
    if (slot?.revision === undefined) throw unavailable();
    const identity = { collection: "record", key, revision: slot.revision };
    if ("deleted" in slot) return { ...identity, deleted: true };
    return {
      ...identity,
      digest: hosted
        .records("work")
        .sync.digest(readV3Value(db, image, "record", key), prefix),
    };
  });
  return {
    epoch,
    head,
    recordFloor,
    items,
    ...(truncated ? { cursor: encode(epoch, head, numbers[limit - 1]!) } : {}),
    truncated,
  };
}
