import { digestValue } from "../../src/core/config/pointer.ts";
import { validateBlockId } from "../../src/generated/validators.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { PORTABLE_MAX_BYTES } from "./portable-limits.ts";
import { stampFormat } from "./format-guard.ts";
import { TABLE_PROBE } from "./store.ts";

export const BODY_BYTES = 32 * 1024;
export const BATCH_SIZE = 64;
export const PAGE_BYTES = 256 * 1024;
export const LIVE_KEYS = 1024;
const DEVICE_REQUESTS = 1024;
const RETAINED_DEVICE_REQUESTS = BATCH_SIZE;
const RECLAIM_BATCHES = 512;
export const streamChangeBudget = (portableBytes: number) =>
  Math.floor(portableBytes / 4);
export const STREAM_LIMITS = {
  streams: 256,
  heads: 16_384,
  changeBytes: streamChangeBudget(PORTABLE_MAX_BYTES),
  requests: 65_536,
};
const HOME = "stream_home";
const segment = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export type StreamItem = {
  scope: "project" | "user";
  block: string;
  name: string;
  device: string;
  sequence: number;
  author: string;
  body: string;
} & (
  | { kind: "log" }
  | { kind: "record"; key: string; base: number; deleted?: boolean }
);

type Position = { epoch: string; txSeq: number };
type Switch = { FORGE_HOME_STREAMS?: string };
const present = (db: SqlDatabase) => !!db.get(TABLE_PROBE, [HOME]);

function enabled(env: Switch) {
  if (env.FORGE_HOME_STREAMS !== "1") throw new Error("Home streams disabled");
}

export function initializeStreams(db: SqlDatabase) {
  if (present(db)) return;
  stampFormat(db, 5);
  db.exec(
    "CREATE TABLE stream_home(epoch TEXT, txSeq INTEGER, floor INTEGER, owner TEXT, bytes INTEGER)",
  );
  db.run("INSERT INTO stream_home VALUES (?,0,0,NULL,0)", [
    crypto.randomUUID(),
  ]);
  db.exec(
    "CREATE TABLE stream_requests(device TEXT, sequence INTEGER, digest TEXT, txSeq INTEGER, revision INTEGER, PRIMARY KEY(device,sequence))",
  );
  db.exec(
    "CREATE TABLE stream_changes(txSeq INTEGER PRIMARY KEY, stream TEXT, item TEXT, revision INTEGER, deleted INTEGER)",
  );
  db.exec("CREATE INDEX stream_deletes ON stream_changes(deleted,txSeq)");
  db.exec(
    "CREATE TABLE stream_heads(stream TEXT, key TEXT, revision INTEGER, txSeq INTEGER UNIQUE, deleted INTEGER, PRIMARY KEY(stream,key))",
  );
  db.exec("CREATE INDEX stream_live ON stream_heads(stream,deleted)");
  db.exec("CREATE TABLE stream_kinds(stream TEXT PRIMARY KEY, kind TEXT)");
}

const label = (s: string) =>
  typeof s === "string" && s.length > 0 && s.length <= 256 && s.isWellFormed();

export class StreamInputError extends Error {}
export class StreamBehind extends Error {}
export class StreamLimitError extends Error {}

const logKeys = new Set(
  "scope block name device sequence author body kind".split(" "),
);
const recordKeys = new Set([...logKeys, "key", "base", "deleted"]);

function validate(item: StreamItem): StreamItem {
  if (!item || typeof item !== "object" || Array.isArray(item))
    throw new StreamInputError("Invalid stream item");
  const allowed = item.kind === "record" ? recordKeys : logKeys;
  for (const key of Object.keys(item))
    if (!allowed.has(key)) throw new StreamInputError("Invalid stream item");
  if (
    !["user", "project"].includes(item.scope) ||
    !validateBlockId(item.block).ok ||
    !label(item.name) ||
    !segment.test(item.name) ||
    !label(item.device) ||
    !label(item.author) ||
    !Number.isSafeInteger(item.sequence) ||
    item.sequence < 1 ||
    (item.kind !== "log" &&
      (item.kind !== "record" ||
        !label(item.key) ||
        !Number.isSafeInteger(item.base) ||
        item.base < 0 ||
        (item.deleted !== undefined && typeof item.deleted !== "boolean")))
  )
    throw new StreamInputError("Invalid stream item");
  if (
    typeof item.body !== "string" ||
    Buffer.byteLength(item.body) > BODY_BYTES
  )
    throw new StreamInputError("Stream body byte limit");
  if (item.kind === "record" && item.deleted && item.body !== "null")
    throw new StreamInputError("Deleted stream item cannot carry a body");
  try {
    JSON.parse(item.body);
  } catch {
    throw new StreamInputError("Invalid stream JSON");
  }
  const out = { ...item };
  if (out.kind === "record" && out.deleted === undefined) delete out.deleted;
  return out;
}

export class RevisionConflict extends Error {
  constructor(revision: number, body: string | null) {
    super("Stream revision conflict");
    this.revision = revision;
    this.body = body;
  }
  readonly revision: number;
  readonly body: string | null;
}

function recordRevision(
  db: SqlDatabase,
  stream: string,
  item: StreamItem & { kind: "record" },
) {
  const head = db.get(
    "SELECT h.revision,h.deleted,c.item FROM stream_heads h LEFT JOIN stream_changes c USING(txSeq) WHERE h.stream=? AND h.key=?",
    [stream, item.key],
  );
  const revision = Number(head?.revision ?? 0);
  if (item.base !== revision) {
    const current = head?.item
      ? (JSON.parse(String(head.item)) as StreamItem)
      : null;
    throw new RevisionConflict(
      revision,
      item.scope === "user" && current?.author !== item.author
        ? null
        : (current?.body ?? null),
    );
  }
  if (!item.deleted && (!head || head.deleted)) {
    const live = db.get(
      "SELECT count(*) AS n FROM stream_heads WHERE stream=? AND deleted=0",
      [stream],
    );
    if (Number(live?.n) >= LIVE_KEYS)
      throw new StreamInputError("Stream live key limit");
  }
  return { revision: revision + 1, live: !!head && !head.deleted };
}

const count = (db: SqlDatabase, table: string) =>
  Number(db.get(`SELECT count(*) AS n FROM ${table}`)?.n);

function append(
  db: SqlDatabase,
  item: StreamItem,
  epoch: string,
  limits: typeof STREAM_LIMITS,
) {
  if (item.scope === "user") {
    const owner = db.get("SELECT owner FROM stream_home")?.owner;
    if (owner == null) db.run("UPDATE stream_home SET owner=?", [item.author]);
    else if (owner !== item.author)
      throw new StreamInputError("Stream home owner mismatch");
  }
  const id = [item.device, item.sequence];
  const digest = digestValue(item);
  const prior = db.get(
    "SELECT * FROM stream_requests WHERE device=? AND sequence=?",
    id,
  );
  if (prior) {
    if (prior.digest !== digest)
      throw new StreamInputError("Stream request id reused");
    return {
      epoch: String(prior.epoch ?? epoch),
      txSeq: Number(prior.txSeq),
      revision: Number(prior.revision),
    };
  }
  if (db.get("SELECT 1 FROM stream_requests WHERE device=? AND sequence>?", id))
    throw new StreamInputError("Stream sequence must increase");
  const stream = JSON.stringify([item.scope, item.block, item.name]);
  const kind = db.get("SELECT kind FROM stream_kinds WHERE stream=?", [stream]);
  if (kind && kind.kind !== item.kind)
    throw new StreamInputError("Stream kind mismatch");
  const { revision, live } =
    item.kind === "record"
      ? recordRevision(db, stream, item)
      : { revision: 0, live: false };
  const encoded = JSON.stringify(item);
  const size = Buffer.byteLength(encoded);
  const bytes = Number(db.get("SELECT bytes FROM stream_home")?.bytes);
  if (
    !(item.kind === "record" && item.deleted && live) &&
    bytes + size > limits.changeBytes
  )
    throw new StreamLimitError("Home stream change byte limit");
  if (!kind && count(db, "stream_kinds") >= limits.streams)
    throw new StreamLimitError("Home streams limit");
  if (
    item.kind === "record" &&
    revision === 1 &&
    count(db, "stream_heads") >= limits.heads
  )
    throw new StreamLimitError("Home stream heads limit");
  if (!kind)
    db.run("INSERT INTO stream_kinds VALUES (?,?)", [stream, item.kind]);
  db.run("UPDATE stream_home SET txSeq=txSeq+1, bytes=bytes+?", [size]);
  const txSeq = Number(db.get("SELECT txSeq FROM stream_home")?.txSeq);
  const deleted = Number(item.kind === "record" && !!item.deleted);
  db.run("INSERT INTO stream_changes VALUES (?,?,?,?,?)", [
    txSeq,
    stream,
    encoded,
    revision,
    deleted,
  ]);
  if (item.kind === "record")
    db.run("INSERT OR REPLACE INTO stream_heads VALUES (?,?,?,?,?)", [
      stream,
      item.key,
      revision,
      txSeq,
      deleted,
    ]);
  db.run(
    "INSERT INTO stream_requests(device,sequence,digest,txSeq,revision) VALUES (?,?,?,?,?)",
    [...id, digest, txSeq, revision],
  );
  db.run(
    "DELETE FROM stream_requests WHERE device=? AND sequence<(SELECT sequence FROM stream_requests WHERE device=? ORDER BY sequence DESC LIMIT 1 OFFSET ?)",
    [item.device, item.device, DEVICE_REQUESTS - 1],
  );
  if (count(db, "stream_requests") > limits.requests)
    throw new StreamLimitError("Home stream requests limit");
  return { epoch, txSeq, revision };
}

export function forgetStreamRequests(db: SqlDatabase, device: string) {
  if (!present(db)) return;
  for (let removed = 0; removed < DEVICE_REQUESTS; removed += BATCH_SIZE) {
    const { changes } = db.run(
      "DELETE FROM stream_requests WHERE rowid IN (SELECT rowid FROM stream_requests WHERE device=? ORDER BY sequence DESC LIMIT ? OFFSET ?)",
      [device, BATCH_SIZE, RETAINED_DEVICE_REQUESTS],
    );
    if (changes < BATCH_SIZE) break;
  }
}

function dropBatch(db: SqlDatabase, after: number) {
  const drop = db.all(
    "SELECT c.txSeq, c.item FROM stream_changes c LEFT JOIN stream_heads h USING(txSeq) WHERE c.txSeq>? AND (c.deleted=1 OR (c.revision>0 AND h.txSeq IS NULL)) ORDER BY c.txSeq LIMIT ?",
    [after, BATCH_SIZE],
  );
  if (!drop.length) return { count: 0, after, removed: 0 };
  const floor = Number(drop.at(-1)!.txSeq);
  let removed = 0;
  for (const r of drop) removed += Buffer.byteLength(String(r.item));
  db.run(
    `DELETE FROM stream_changes WHERE txSeq IN (${drop.map(() => "?").join()})`,
    drop.map((r) => Number(r.txSeq)),
  );
  db.run("UPDATE stream_home SET floor=max(floor,?), bytes=bytes-?", [
    floor,
    removed,
  ]);
  return { count: drop.length, after: floor, removed };
}

function reclaim(db: SqlDatabase, limit: number, needed: number) {
  let bytes = Number(db.get("SELECT bytes FROM stream_home")?.bytes);
  if (bytes + needed <= limit) return;
  const target = Math.floor((limit * 3) / 4);
  let after = 0;
  for (let i = 0; i < RECLAIM_BATCHES && bytes + needed > target; i++) {
    const dropped = dropBatch(db, after);
    if (!dropped.count) break;
    after = dropped.after;
    bytes -= dropped.removed;
    if (dropped.count < BATCH_SIZE) break;
  }
}

export function appendStreams(
  db: SqlDatabase,
  env: Switch,
  items: readonly StreamItem[],
  limits = STREAM_LIMITS,
  beforeWrite?: () => void,
) {
  enabled(env);
  if (!items.length || items.length > BATCH_SIZE)
    throw new StreamInputError("Stream batch size limit");
  return db.transaction(() => {
    beforeWrite?.();
    initializeStreams(db);
    const valid = items.map(validate);
    const needed = valid.reduce(
      (sum, item) => sum + Buffer.byteLength(JSON.stringify(item)),
      0,
    );
    reclaim(db, limits.changeBytes, needed);
    const epoch = String(db.get("SELECT epoch FROM stream_home")?.epoch);
    return valid.map((item) => append(db, item, epoch, limits));
  });
}

export function readStreams(
  db: SqlDatabase,
  since?: Position & { rebuildingFrom?: number },
  bytes = PAGE_BYTES,
  requiredTxSeq = 0,
) {
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > PAGE_BYTES)
    throw new Error("Stream page byte limit");
  return db.transaction(() => {
    const home = present(db) ? db.get("SELECT * FROM stream_home") : undefined;
    const epoch = String(home?.epoch ?? "");
    const floor = Number(home?.floor ?? 0);
    const end = Number(home?.txSeq ?? 0);
    if (end < requiredTxSeq) throw new StreamBehind();
    let txSeq = since?.txSeq ?? 0;
    const changes: { txSeq: number; revision: number; item: StreamItem }[] = [];
    if (
      since &&
      (since.epoch !== epoch ||
        !Number.isSafeInteger(txSeq) ||
        txSeq < 0 ||
        txSeq > end ||
        (txSeq < floor && since.rebuildingFrom !== floor))
    )
      return { restart: true as const, tombstoneWatermarkSeq: floor };
    bytes -= Buffer.byteLength(JSON.stringify(page())) + 64;
    if (bytes < 0) throw new Error("Stream page byte limit");
    while (txSeq < end) {
      const rows = db.all(
        "SELECT c.* FROM stream_changes c LEFT JOIN stream_heads h USING(txSeq) WHERE c.txSeq>? AND (c.txSeq>? OR c.revision=0 OR h.txSeq IS NOT NULL) ORDER BY c.txSeq LIMIT 8",
        [txSeq, floor],
      );
      if (!rows.length) {
        if (end > floor)
          return { restart: true as const, tombstoneWatermarkSeq: floor };
        txSeq = end;
        break;
      }
      for (const row of rows) {
        const change = {
          txSeq: Number(row.txSeq),
          revision: Number(row.revision),
          item: JSON.parse(String(row.item)) as StreamItem,
        };
        if (change.txSeq > Math.max(floor, txSeq) + 1)
          return { restart: true as const, tombstoneWatermarkSeq: floor };
        bytes -= Buffer.byteLength(JSON.stringify(change)) + 1;
        if (bytes < 0) {
          if (!changes.length) throw new Error("Stream page byte limit");
          return page();
        }
        changes.push(change);
        txSeq = change.txSeq;
      }
    }
    return page();
    function page() {
      return {
        restart: false as const,
        changes,
        tombstoneWatermarkSeq: floor,
        next: {
          epoch,
          txSeq,
          ...(txSeq < floor ? { rebuildingFrom: floor } : {}),
        },
        more: txSeq < end,
      };
    }
  });
}

export function rotateStreamEpoch(db: SqlDatabase) {
  if (!present(db)) return;
  db.run("UPDATE stream_home SET epoch=?", [crypto.randomUUID()]);
}
