import { resolve } from "node:path";
import {
  acquireSqliteLock,
  openDeviceRecordStore,
} from "../adapters/store-sqlite/index.ts";
import { secretShape } from "../blocks/agent-config/secrets.ts";
import { ForgeFailure } from "../contract/failure.ts";
import {
  BATCH_SIZE,
  EPOCH_CHANGED,
  parseStreamBody,
  RevisionConflict,
  type StreamItem,
  type StreamReceipt as Receipt,
  validateStreamItem,
} from "../contract/stream.ts";
import type { SqlDatabase, SqlRow } from "../ports/store.ts";
import { deviceStoreSecurity } from "./state.ts";

type Edit<T = StreamItem> = T extends StreamItem
  ? Omit<T, "device" | "sequence">
  : never;
type Destination = { readonly origin: string; readonly project: string };
export type Sender = Destination & {
  epoch(): Promise<string>;
  appendIfEpoch(
    epoch: string,
    items: readonly StreamItem[],
  ): Promise<readonly Receipt[]>;
};
type Waiting = {
  item: StreamItem;
  conflict: { revision: number; body: string | null } | null;
};
export class OutboxRecordFailure extends ForgeFailure {
  readonly receipts: readonly Receipt[];
  constructor(
    code: "OUTBOX_ACK_NOT_RECORDED" | "OUTBOX_CONFLICT_NOT_RECORDED",
    message: string,
    receipts: ReadonlyArray<Receipt>,
    cause: unknown,
    observed: Record<string, unknown>,
  ) {
    super({ code, message, retry: "reconcile_first", observed });
    this.name = "OutboxRecordFailure";
    this.receipts = receipts;
    Object.defineProperty(this, "cause", { value: cause });
  }
}

export interface StreamOutbox {
  enqueue(offline: "queue" | "refuse", edit: Edit): number;
  waiting(): Waiting[];
  drain(send: Sender): Promise<number>;
  close(): Promise<void>;
}

function local<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof ForgeFailure || !(error instanceof Error)) throw error;
    const { code, errcode, errno } = error as NodeJS.ErrnoException & {
      errcode?: number;
    };
    const primary = (errcode ?? errno ?? 0) & 255;
    if (
      primary !== 5 &&
      primary !== 6 &&
      code !== "SQLITE_BUSY" &&
      code !== "SQLITE_LOCKED" &&
      !/database (?:table )?is locked|SQLITE_BUSY/iu.test(error.message)
    )
      throw error;
    throw new ForgeFailure({
      code: "UNAVAILABLE",
      message:
        "Another Forge process is using the offline queue. Wait for it to finish and try again.",
      retry: "safe",
    });
  }
}

function initialize(
  db: SqlDatabase,
  device: string,
  epoch: string,
  target: Destination,
) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS cursor(device TEXT, epoch TEXT, sequence INTEGER, tx INTEGER)",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS pending(seq INTEGER PRIMARY KEY, item TEXT, target TEXT, winner TEXT)",
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS conflicts ON pending(target) WHERE winner IS NOT NULL",
  );
  const old = db.get("SELECT * FROM cursor");
  if (old && (old.device !== device || (epoch !== "" && old.epoch !== epoch)))
    throw new Error("Outbox device or epoch changed");
  db.exec("CREATE TABLE IF NOT EXISTS destination(origin TEXT, project TEXT)");
  const saved = db.get("SELECT * FROM destination");
  if (saved) {
    if (saved.origin !== target.origin || saved.project !== target.project)
      throw new Error("Outbox belongs to a different origin or project");
  } else {
    if (old && db.get("SELECT 1 FROM pending LIMIT 1"))
      throw new Error(
        "Queued edits have no recorded project. Reconcile them before syncing.",
      );
    db.run("INSERT INTO destination VALUES(?,?)", [
      target.origin,
      target.project,
    ]);
  }
  if (!old) db.run("INSERT INTO cursor VALUES(?,?,0,0)", [device, epoch]);
}

function screen(key: string, value: unknown) {
  if (secretShape(key) || (typeof value === "string" && secretShape(value)))
    throw new Error("Refusing secret in offline edit");
  if (
    typeof value === "number" &&
    (!Number.isFinite(value) ||
      (Number.isInteger(value) && !Number.isSafeInteger(value)))
  )
    throw new Error("Unsafe number in offline edit");
  return value;
}

function decimal(text: string) {
  const [mantissa = "", exponent = "0"] = text.toLowerCase().split("e");
  const [whole, fraction = ""] = mantissa.replace("-", "").split(".");
  const digits = (whole + fraction).replace(/^0+/u, "");
  const significant = digits.replace(/0+$/u, "");
  return significant
    ? significant +
        "e" +
        (Number(exponent) -
          fraction.length +
          digits.length -
          significant.length)
    : "0";
}

function screenedBody(body: string) {
  parseStreamBody(body);
  const value: unknown = JSON.parse(
    body,
    (key: string, value: unknown, context?: { source?: string }) => {
      if (typeof value !== "number") return value;
      screen(key, value);
      const source = context?.source;
      if (!source)
        throw new Error("Cannot verify offline number in " + (key || "body"));
      if (decimal(source) === decimal(String(value))) return value;
      return (JSON as JSON & { rawJSON(text: string): unknown }).rawJSON(
        source,
      );
    },
  );
  const text = JSON.stringify(value, screen);
  if (secretShape(text)) throw new Error("Refusing secret in offline edit");
  return text;
}

function winnerBody(body: string | null) {
  try {
    return body === null ? null : screenedBody(body);
  } catch {
    return null;
  }
}

function enqueue(db: SqlDatabase, device: string, edit: Edit) {
  const sequence = Number(db.get("SELECT sequence FROM cursor")?.sequence) + 1;
  const item = validateStreamItem({ ...edit, device, sequence });
  item.body = screenedBody(item.body);
  validateStreamItem(item);
  const text = JSON.stringify(item, screen);
  if (secretShape(text)) throw new Error("Refusing secret in offline edit");
  const usage = db.get(
    "SELECT count(*) AS n,total(length(CAST(item AS BLOB))) AS bytes FROM pending",
  );
  if (
    Number(usage?.n) >= 1000 ||
    Number(usage?.bytes) + Buffer.byteLength(text) > 8 * 1024 * 1024
  )
    throw new Error("Offline outbox full; sync or reconcile waiting edits");
  const target =
    item.kind === "record"
      ? JSON.stringify([item.scope, item.block, item.name, item.key])
      : null;
  db.run("INSERT INTO pending VALUES(?,?,?,NULL)", [sequence, text, target]);
  db.run("UPDATE cursor SET sequence=?", [sequence]);
  return sequence;
}

const decode = (row: SqlRow) => JSON.parse(String(row.item)) as StreamItem;

export async function openStreamOutbox(
  deviceRoot: string,
  device: string,
  epoch: string,
  { origin, project }: Destination,
): Promise<StreamOutbox> {
  if (typeof epoch !== "string" || !device || secretShape(device))
    throw new Error("Expected a stream epoch string and non-secret device");
  if (!origin || !project)
    throw new Error("Expected an outbox origin and project");
  const path = resolve(deviceRoot, "stream-outbox.sqlite");
  const opened = await openDeviceRecordStore(path, false, (verify) =>
    deviceStoreSecurity(!!verify),
  );
  if (!opened?.ok) throw new Error("Private stream outbox unavailable");
  const db = opened.handle.value;
  try {
    local(() =>
      db.transaction(() => initialize(db, device, epoch, { origin, project })),
    );
  } catch (error) {
    await opened.handle.close();
    throw error;
  }
  return {
    close: () => opened.handle.close(),
    enqueue(offline, edit) {
      if (offline !== "queue")
        throw new Error("This stream refuses offline edits");
      return local(() => db.transaction(() => enqueue(db, device, edit)));
    },
    waiting: () =>
      local(() => db.all("SELECT * FROM pending ORDER BY seq")).map((row) => ({
        item: decode(row),
        conflict: row.winner
          ? (JSON.parse(String(row.winner)) as Waiting["conflict"])
          : null,
      })),
    async drain(send) {
      if (send.origin !== origin || send.project !== project)
        throw new Error("Sender belongs to a different origin or project");
      const lock = await acquireSqliteLock(path + ".lock", "exclusive");
      try {
        return await drain(db, send, device);
      } finally {
        lock.release();
      }
    },
  };
}

async function drain(db: SqlDatabase, send: Sender, device: string) {
  const cursor = local(() => db.get("SELECT * FROM cursor"));
  let tx = Number(cursor?.tx);
  let bound = String(cursor?.epoch ?? "");
  for (;;) {
    const remote = await send.epoch();
    if (bound && remote !== bound) throw new Error(EPOCH_CHANGED);
    const rows = local(() =>
      db.all(
        "SELECT item FROM pending p WHERE seq<=? AND winner IS NULL AND NOT EXISTS (SELECT 1 FROM pending c WHERE c.winner IS NOT NULL AND c.target=p.target) ORDER BY seq LIMIT ?",
        [Number(cursor?.sequence), BATCH_SIZE],
      ),
    );
    const items = rows.map(decode);
    const first = items[0];
    if (!first) return tx;
    if (!bound && remote) {
      local(() =>
        db.transaction(() => db.run("UPDATE cursor SET epoch=?", [remote])),
      );
      bound = remote;
    }
    const record = items.findIndex((item) => item.kind === "record");
    const batch = record < 0 ? items : items.slice(0, record || 1);
    while (
      batch.length > 1 &&
      Buffer.byteLength(JSON.stringify(batch)) > 500 * 1024
    )
      batch.splice(Math.ceil(batch.length / 2));
    const ids = batch.map((item) => item.sequence);
    let answers: readonly Receipt[];
    try {
      answers = await send.appendIfEpoch(bound, batch);
    } catch (error) {
      if (!(error instanceof RevisionConflict) || first.kind !== "record")
        throw error;
      const { revision, body } = error;
      try {
        db.transaction(() =>
          db.run("UPDATE pending SET winner=? WHERE seq=?", [
            JSON.stringify({ revision, body: winnerBody(body) }),
            first.sequence,
          ]),
        );
      } catch (cause) {
        throw new OutboxRecordFailure(
          "OUTBOX_CONFLICT_NOT_RECORDED",
          "The home reported a conflict, but the local outbox could not record it; the edit stays queued and the next drain will check it again.",
          [],
          cause,
          { sequence: first.sequence, revision },
        );
      }
      continue;
    }
    if (answers.length !== ids.length)
      throw new Error("Incomplete home response");
    const nextEpoch = bound || answers[0]?.epoch;
    if (typeof nextEpoch !== "string" || !nextEpoch)
      throw new Error("Unexpected home receipt");
    for (const [index, id] of ids.entries()) {
      const answer = answers[index];
      if (
        !answer ||
        answer.device !== device ||
        answer.sequence !== id ||
        answer.epoch !== nextEpoch ||
        !Number.isSafeInteger(answer.txSeq) ||
        answer.txSeq <= tx
      )
        throw new Error("Unexpected home receipt");
      tx = answer.txSeq;
    }
    const revision = first.kind === "record" ? answers[0]!.revision : undefined;
    if (
      first.kind === "record" &&
      (!Number.isSafeInteger(revision) || revision !== first.base + 1)
    )
      throw new Error("Unexpected home revision");
    try {
      db.transaction(() => {
        if (first.kind === "record") {
          const next = db.get(
            "SELECT item FROM pending WHERE target=(SELECT target FROM pending WHERE seq=?) AND seq>? ORDER BY seq LIMIT 1",
            [first.sequence, first.sequence],
          );
          if (next) {
            const item = decode(next);
            db.run("UPDATE pending SET item=? WHERE seq=?", [
              JSON.stringify({ ...item, base: revision }),
              item.sequence,
            ]);
          }
        }
        for (const id of ids) db.run("DELETE FROM pending WHERE seq=?", [id]);
        db.run("UPDATE cursor SET epoch=?, tx=?", [nextEpoch, tx]);
      });
    } catch (cause) {
      const receipts = answers.map((answer) => ({
        device: answer.device,
        sequence: answer.sequence,
        epoch: answer.epoch,
        txSeq: answer.txSeq,
        revision: answer.revision,
      }));
      throw new OutboxRecordFailure(
        "OUTBOX_ACK_NOT_RECORDED",
        "The home already saved this batch, but the local outbox could not record the confirmation; the edits stay queued and the next drain will resend them without doubling.",
        receipts,
        cause,
        { receipts },
      );
    }
    bound = nextEpoch;
  }
}
