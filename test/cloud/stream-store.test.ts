import { streamChangeBudget } from "../../cloud/src/stream-store.ts";
import { EXPORT_BYTES } from "../../cloud/src/v3-export.ts";
import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { storageOf } from "../../cloud/conformance/storage.ts";
import {
  checkStoredFormat,
  stampFormat,
} from "../../cloud/src/format-guard.ts";
import {
  createV3Host,
  checkServeFormat,
} from "../../cloud/src/serve-bridge.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { streamState } from "../../cloud/src/stream-backup.ts";
import {
  appendStreams,
  BATCH_SIZE,
  BODY_BYTES,
  EPOCH_CHANGED,
  LIVE_KEYS,
  PAGE_BYTES,
  readStreams,
  RevisionConflict,
  STREAM_LIMITS,
  StreamInputError,
  StreamLimitError,
  type StreamItem,
} from "../../cloud/src/stream-store.ts";
import { hasPriorV3RestoreState } from "../../cloud/src/v3-store.ts";

setDefaultTimeout(10000);
const on = { FORGE_HOME_STREAMS: "1" };
const record = {
  scope: "project",
  block: "io.example/test",
  name: "some-keys",
  device: "a",
  sequence: 1,
  author: "owner",
  body: '{ "unknown": [9007199254740993, "🐈"] }',
  kind: "record",
  key: "k",
  base: 0,
} as const;
const log = {
  scope: "user",
  block: record.block,
  name: "events",
  device: "b",
  sequence: 1,
  author: "owner",
  body: "null",
  kind: "log",
} as const;
function fixture(before?: (sql: string) => void) {
  const sql = new Database(":memory:");
  const { storage } = storageOf(sql, undefined, before);
  const db = writableStore(storage);
  const write = (...items: StreamItem[]) => appendStreams(db, on, items);
  const read = (since?: Parameters<typeof readStreams>[1], bytes?: number) => {
    const page = readStreams(db, since, bytes);
    if (page.restart) throw new Error("Unexpected restart");
    return page;
  };
  return { db, storage, sql, write, read };
}

test("disabled writes touch nothing and reads leave the SQLite image unchanged", () => {
  let calls = 0;
  const { sql, db, read } = fixture(() => calls++);
  const before = sql.serialize();
  expect(() => appendStreams(db, {}, [record])).toThrow("disabled");
  expect(calls).toBe(0);
  expect(read().changes).toEqual([]);
  expect(sql.serialize()).toEqual(before);
});

test("crash on item two rolls back schema, marker, receipt and position", () => {
  let inserts = 0;
  const { db, storage, write, read } = fixture((s) => {
    if (s.startsWith("INSERT INTO stream_changes") && ++inserts === 2)
      throw new Error("crash");
  });
  expect(() => write(record, log)).toThrow("crash");
  expect(db.all("SELECT name FROM sqlite_schema")).toEqual([]);
  expect(checkStoredFormat(storage, 4).ok).toBe(true);
  expect(write(record, log).map((r) => r.txSeq)).toEqual([1, 2]);
  expect(read().changes.map((c) => c.item)).toEqual([record, log]);
  expect(checkStoredFormat(storage, 4).ok).toBe(false);
  expect(checkStoredFormat(storage)).toEqual({ ok: true, requiredVersion: 5 });
});

test("stream writes require reader 5 regardless of reopen order", () => {
  for (const reopenFirst of [true, false]) {
    const { db, storage, write } = fixture();
    if (reopenFirst) stampFormat(db, 4);
    expect(checkStoredFormat(storage, 4).ok).toBe(true);
    checkServeFormat(storage, 4);
    write(record);
    if (!reopenFirst) stampFormat(db, 4);
    expect(() => checkServeFormat(storage, 4)).toThrow("older");
    checkServeFormat(storage);
    expect(checkStoredFormat(storage, 4)).toMatchObject({
      ok: false,
      reason: "binary_too_old",
    });
    expect(checkStoredFormat(storage)).toEqual({
      ok: true,
      requiredVersion: 5,
    });
  }
});

test("competing bases return the winning opaque JSON and roll back the losing batch", () => {
  const { write, read } = fixture();
  write(record);
  try {
    write(log, { ...record, device: "b", sequence: 2, body: "false" });
    throw new Error("accepted");
  } catch (error) {
    expect(error).toBeInstanceOf(RevisionConflict);
    expect(error).toMatchObject({ revision: 1, body: record.body });
    expect(String(error)).not.toContain("unknown");
  }
  expect(read().changes).toHaveLength(1);
  expect(write(log)[0]?.txSeq).toBe(2);
});

test("lost answer survives reopening and later revisions, changed requests and decreasing ids fail", () => {
  const { storage, write, read } = fixture();
  const first = write(record);
  write({ ...record, sequence: 3, base: 1, body: "true" });
  expect(appendStreams(writableStore(storage), on, [record])).toEqual(first);
  expect(() => write({ ...record, body: "null" })).toThrow("reused");
  expect(() => write({ ...record, sequence: 2 })).toThrow("increase");
  expect(read().changes).toHaveLength(2);
});

test("stream identity separates scope, publisher and name and fixes kind", () => {
  const { write } = fixture();
  expect(
    write(
      record,
      { ...record, sequence: 2, scope: "user" },
      { ...record, sequence: 3, block: "io.other/test" },
      { ...record, sequence: 4, name: "other" },
    ).map((r) => r.revision),
  ).toEqual([1, 1, 1, 1]);
  expect(() =>
    write({ ...log, name: record.name, scope: record.scope }),
  ).toThrow("kind");
  for (const bad of [
    { block: "bad" },
    { name: "bad/name" },
    { name: "bad--name" },
    { sequence: 0 },
    { author: "" },
  ])
    expect(() => write({ ...record, ...bad })).toThrow("Invalid");
  expect(() => write({ ...record, body: "secret" })).toThrow(
    /^Invalid stream JSON$/,
  );
});

test("two devices append logs across bounded pages, foreign epochs and gaps restart", () => {
  const { db, write, read } = fixture();
  const receipts = write(
    ...Array.from({ length: 20 }, (_, i) => ({
      ...log,
      device: String(i % 2),
      sequence: i + 1,
      body: JSON.stringify("x".repeat(300)),
    })),
  );
  let page = read(undefined, 850);
  const seen: number[] = [];
  for (;;) {
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(850);
    seen.push(...page.changes.map((c) => c.txSeq));
    if (!page.more) break;
    page = read(page.next, 850);
  }
  expect(seen).toEqual(receipts.map((r) => r.txSeq));
  expect(page.next.txSeq).toBe(receipts.at(-1)!.txSeq);
  expect(readStreams(db, { ...page.next, epoch: "old" }).restart).toBe(true);
  db.run("DELETE FROM stream_changes WHERE txSeq=3");
  expect(readStreams(db, receipts[0]).restart).toBe(true);
});

test("pruning advances the floor atomically, full pages retain logs without resurrecting records", () => {
  let crash = true;
  const { db, write, read } = fixture((s) => {
    if (crash && s.startsWith("UPDATE stream_home SET floor"))
      throw new Error("crash");
  });
  const [first] = write(record, log, { ...log, sequence: 2 });
  const deletion = {
    ...record,
    sequence: 2,
    base: 1,
    deleted: true,
    body: "null",
  };
  const answer = write(deletion);
  expect(read(first).changes.at(-1)).toEqual({
    txSeq: 4,
    revision: 2,
    item: deletion,
  });
  const stored = Number(db.get("SELECT bytes FROM stream_home")?.bytes);
  const tight = {
    ...STREAM_LIMITS,
    changeBytes: stored + 1,
  };
  const next = { ...record, sequence: 3, base: 2 };
  expect(() => appendStreams(db, on, [next], tight)).toThrow("crash");
  expect(read().tombstoneWatermarkSeq).toBe(0);
  crash = false;
  expect(appendStreams(db, on, [next], tight)[0]?.revision).toBe(3);
  expect(readStreams(db, first)).toEqual({
    restart: true,
    tombstoneWatermarkSeq: 4,
  });
  const start = read(undefined, 490);
  expect(start.changes.map((c) => c.txSeq)).toEqual([2]);
  expect(read(start.next).changes.map((c) => c.txSeq)).toEqual([3, 5]);
  expect(write(deletion)).toEqual(answer);
  expect(read().changes.at(-1)?.item).toEqual(next);
});

test("body, batch, page and live key limits fail explicitly and deletion frees capacity", () => {
  const { write, read } = fixture();
  expect(() =>
    write({ ...record, body: JSON.stringify("é".repeat(BODY_BYTES / 2)) }),
  ).toThrow("body byte");
  expect(() =>
    write(...Array.from({ length: BATCH_SIZE + 1 }, () => log)),
  ).toThrow("batch size");
  expect(() => read(undefined, PAGE_BYTES + 1)).toThrow("page byte");
  for (let i = 0; i < LIVE_KEYS; i += BATCH_SIZE)
    write(
      ...Array.from({ length: BATCH_SIZE }, (_, j) => ({
        ...record,
        key: String(i + j),
        sequence: i + j + 1,
      })),
    );
  expect(() => read(undefined, 300)).toThrow("page byte");
  expect(() => write({ ...record, sequence: LIVE_KEYS + 1 })).toThrow(
    "live key",
  );
  write(
    {
      ...record,
      key: "0",
      deleted: true,
      base: 1,
      sequence: LIVE_KEYS + 1,
      body: "null",
    },
    { ...record, sequence: LIVE_KEYS + 2 },
  );
});

test("restore sees occupied stream storage", () => {
  const { db, write } = fixture();
  write(record);
  expect(hasPriorV3RestoreState(db)).toBe(true);
});

test("one removal takes at most a batch and subsequent floors never retreat", () => {
  const { db, write, read } = fixture();
  const deletion = { ...record, deleted: true, body: "null" };
  write(
    ...Array.from({ length: BATCH_SIZE }, (_, i) => ({
      ...deletion,
      key: String(i),
      sequence: i + 1,
    })),
  );
  write({ ...deletion, sequence: BATCH_SIZE + 1 });
  const stored = Number(db.get("SELECT bytes FROM stream_home")?.bytes);
  const tight = {
    ...STREAM_LIMITS,
    changeBytes: stored + 1,
  };
  appendStreams(db, on, [{ ...log, sequence: 1, body: '"a"' }], tight);
  expect(read().tombstoneWatermarkSeq).toBe(BATCH_SIZE);
  const afterOne = Number(db.get("SELECT bytes FROM stream_home")?.bytes);
  appendStreams(db, on, [{ ...log, sequence: 2, body: '"b"' }], {
    ...STREAM_LIMITS,
    changeBytes: afterOne + 1,
  });
  expect(read().tombstoneWatermarkSeq).toBe(BATCH_SIZE + 1);
  expect(read().changes.every((c) => c.item.kind === "log")).toBe(true);
});

test("user scope allows only the first author and refuses others before reading or comparing", () => {
  const { write, read } = fixture();
  const secret = JSON.stringify({ note: "private-owner-text" });
  const first = {
    ...record,
    scope: "user" as const,
    author: "alice",
    body: secret,
  };
  write(first);
  for (const probe of [
    {
      ...first,
      device: "z",
      sequence: 1,
      key: "other",
      base: 0,
      author: "bob",
      body: "null",
    },
    { ...first, author: "bob", body: "null" },
    {
      ...first,
      device: "z",
      sequence: 1,
      base: 0,
      author: "bob",
      body: "false",
    },
  ]) {
    try {
      write(probe);
      throw new Error("accepted");
    } catch (error) {
      expect(error).toBeInstanceOf(StreamInputError);
      expect(String(error)).toContain("owner");
      expect(String(error)).not.toContain("private-owner-text");
    }
  }
  expect(
    write({
      ...record,
      scope: "project",
      device: "z",
      sequence: 1,
      author: "bob",
    })[0]?.revision,
  ).toBe(1);
  expect(read().changes).toHaveLength(2);
});

test("validate rejects unknown fields, log record fields, and normalizes explicit deleted undefined", () => {
  const { write, read } = fixture();
  const first = write(record);
  const bloated = {
    ...record,
    sequence: 2,
    base: 1,
    extra: "x".repeat(300_000),
  } as StreamItem;
  expect(() => write(bloated)).toThrow("Invalid stream item");
  expect(read().changes).toHaveLength(1);
  for (const bad of [
    { ...log, key: "k" },
    { ...log, base: 0 },
    { ...log, deleted: false },
    { ...log, extra: true },
  ])
    expect(() => write(bad as StreamItem)).toThrow("Invalid stream item");
  expect(
    write({ ...record, deleted: undefined } as unknown as StreamItem),
  ).toEqual(first);
  expect(read().changes).toHaveLength(1);
  expect(Object.hasOwn(read().changes[0]!.item, "deleted")).toBe(false);
});

test("home limits refuse the whole batch while deleting an existing key works at the heads limit", () => {
  const { db, read } = fixture();
  const send = (
    items: StreamItem[],
    limits: {
      streams: number;
      heads: number;
      changeBytes: number;
      requests: number;
    },
  ) => appendStreams(db, on, items, limits);
  const open = {
    streams: 100,
    heads: 100,
    changeBytes: 1_000_000,
    requests: 100,
  };

  send([record], { ...open, streams: 1 });
  expect(() =>
    send([log, { ...log, sequence: 2 }], { ...open, streams: 1 }),
  ).toThrow("streams limit");
  expect(read().changes).toHaveLength(1);

  expect(() =>
    send(
      [
        { ...record, sequence: 2, base: 1, body: "true" },
        { ...record, sequence: 3, key: "k2", base: 0, body: "true" },
      ],
      { ...open, heads: 1 },
    ),
  ).toThrow("heads limit");
  expect(read().changes).toHaveLength(1);

  const liveBytes = Number(db.get("SELECT bytes FROM stream_home")?.bytes);
  expect(() =>
    send(
      [
        {
          ...record,
          sequence: 2,
          base: 1,
          body: JSON.stringify("y".repeat(64)),
        },
      ],
      { ...open, changeBytes: liveBytes + 10 },
    ),
  ).toThrow("change byte limit");
  expect(read().changes).toHaveLength(1);

  send([{ ...record, sequence: 2, base: 1, deleted: true, body: "null" }], {
    ...open,
    heads: 1,
  });
  expect(() =>
    send([{ ...record, sequence: 3, key: "k2", base: 0 }], {
      ...open,
      heads: 1,
    }),
  ).toThrow("heads limit");

  expect(() =>
    send([{ ...record, sequence: 3, base: 2, body: "true" }], {
      ...open,
      requests: 2,
    }),
  ).toThrow("requests limit");
  expect(read().changes).toHaveLength(2);
});

test("pruning drops superseded record rows at or below the floor and updates stored bytes", () => {
  const { db, write, read } = fixture();
  const base = { ...record, body: "null" };
  let last: StreamItem = base;
  write(base);
  for (let i = 1; i < 20; i++) {
    last = { ...base, sequence: i + 1, base: i, body: JSON.stringify(i) };
    write(last);
  }
  const keptLog = { ...log, device: "l", sequence: 1, body: '"keep"' };
  write(keptLog);
  write({
    ...record,
    key: "gone",
    device: "d",
    sequence: 1,
    base: 0,
    deleted: true,
    body: "null",
  });
  expect(db.all("SELECT txSeq FROM stream_changes")).toHaveLength(22);
  const stored = Number(db.get("SELECT bytes FROM stream_home")?.bytes);
  const extra = { ...log, device: "l", sequence: 2, body: '"after"' };
  appendStreams(db, on, [extra], {
    ...STREAM_LIMITS,
    changeBytes: stored + 1,
  });
  const rows = db.all("SELECT txSeq, item FROM stream_changes ORDER BY txSeq");
  expect(rows).toHaveLength(3);
  expect(Number(db.get("SELECT bytes FROM stream_home")?.bytes)).toBe(
    rows.reduce((sum, r) => sum + Buffer.byteLength(String(r.item)), 0),
  );
  expect(read().changes.map((c) => c.item)).toEqual([last, keptLog, extra]);
});

test("200 edits of one key without deletion prune to one row, reread matches and behind reader restarts", () => {
  const { db, write, read } = fixture();
  let last: StreamItem = { ...record, body: "0" };
  const first = write(last)[0]!;
  for (let i = 1; i < 200; i++) {
    last = { ...record, sequence: i + 1, base: i, body: JSON.stringify(i) };
    write(last);
  }
  expect(db.all("SELECT txSeq FROM stream_changes")).toHaveLength(200);
  const prev = last;
  last = { ...record, sequence: 201, base: 200, body: '"200"' };
  const itemSize = Buffer.byteLength(JSON.stringify(last));
  appendStreams(db, on, [last], {
    ...STREAM_LIMITS,
    changeBytes: itemSize * 2,
  });
  expect(db.all("SELECT txSeq FROM stream_changes")).toHaveLength(2);
  const full = read();
  expect(full.changes.map((c) => c.item)).toEqual([prev, last]);
  expect(full.tombstoneWatermarkSeq).toBe(199);
  expect(readStreams(db, first)).toEqual({
    restart: true,
    tombstoneWatermarkSeq: 199,
  });
});

test("1100 requests from one device keep the newest 1024, retry newest succeeds and oldest is refused", () => {
  const { db, write } = fixture();
  const item = (sequence: number): StreamItem => ({
    ...record,
    sequence,
    base: sequence - 1,
    body: JSON.stringify(sequence),
  });
  let newest!: ReturnType<typeof write>;
  for (let start = 1; start <= 1100; start += BATCH_SIZE) {
    const batch: StreamItem[] = [];
    for (let s = start; s < start + BATCH_SIZE && s <= 1100; s++)
      batch.push(item(s));
    newest = write(...batch);
  }
  const rows = db.all(
    "SELECT sequence FROM stream_requests WHERE device=? ORDER BY sequence",
    [record.device],
  );
  expect(rows).toHaveLength(1024);
  expect(Number(rows[0]!.sequence)).toBe(77);
  expect(Number(rows.at(-1)!.sequence)).toBe(1100);
  expect(write(item(1100))).toEqual([newest.at(-1)!]);
  expect(() => write(item(1))).toThrow("must increase");
});

test("full device continues at the requests limit while another device is refused", () => {
  const { db, write } = fixture();
  const open = {
    streams: 100,
    heads: 100,
    changeBytes: 1_000_000,
    requests: 1024,
  };
  write(record);
  db.transaction(() => {
    for (let s = 2; s <= 1024; s++)
      db.run(
        "INSERT INTO stream_requests(device,sequence,digest,txSeq,revision) VALUES (?,?,?,?,?)",
        [record.device, s, `d${s}`, s, 1],
      );
  });
  expect(db.all("SELECT sequence FROM stream_requests")).toHaveLength(1024);
  expect(
    appendStreams(
      db,
      on,
      [{ ...record, sequence: 1025, base: 1, body: "true" }],
      open,
    )[0]?.revision,
  ).toBe(2);
  const rows = db.all(
    "SELECT sequence FROM stream_requests WHERE device=? ORDER BY sequence",
    [record.device],
  );
  expect(rows).toHaveLength(1024);
  expect(Number(rows[0]!.sequence)).toBe(2);
  expect(Number(rows.at(-1)!.sequence)).toBe(1025);
  expect(() =>
    appendStreams(
      db,
      on,
      [{ ...record, device: "other", sequence: 1, key: "k2", base: 0 }],
      open,
    ),
  ).toThrow("requests limit");
  expect(db.all("SELECT sequence FROM stream_requests")).toHaveLength(1024);
});

test("labels and keys reject lone surrogates while accepting valid surrogate pairs", () => {
  const { write } = fixture();
  for (const bad of ["\uD800", "\uDC00", "a\uD800b"])
    for (const field of [
      { key: bad },
      { device: bad },
      { author: bad },
      { name: bad },
    ])
      expect(() => write({ ...record, ...field })).toThrow("Invalid");
  expect(
    write({
      ...record,
      key: "k-🐈",
      device: "d-🐈",
      author: "a-🐈",
    })[0]?.revision,
  ).toBe(1);
});

test("byte limit permits deleting an existing live record while keeping other limits", () => {
  const { db, write } = fixture();
  write(
    {
      ...record,
      key: "k1",
      sequence: 1,
      body: JSON.stringify("x".repeat(512)),
    },
    {
      ...record,
      key: "k2",
      sequence: 2,
      body: JSON.stringify("y".repeat(512)),
    },
  );
  const stored = Number(db.get("SELECT bytes FROM stream_home")?.bytes);
  const full = {
    streams: 100,
    heads: 100,
    changeBytes: stored,
    requests: 100,
  };
  expect(() =>
    appendStreams(
      db,
      on,
      [{ ...record, key: "k1", sequence: 3, base: 1, body: "true" }],
      full,
    ),
  ).toThrow("change byte limit");
  expect(() =>
    appendStreams(
      db,
      on,
      [
        {
          ...record,
          key: "missing",
          sequence: 3,
          base: 0,
          deleted: true,
          body: "null",
        },
      ],
      full,
    ),
  ).toThrow("change byte limit");
  expect(
    appendStreams(
      db,
      on,
      [
        {
          ...record,
          key: "k1",
          sequence: 3,
          base: 1,
          deleted: true,
          body: "null",
        },
      ],
      full,
    )[0]?.revision,
  ).toBe(2);
  expect(() =>
    appendStreams(
      db,
      on,
      [
        {
          ...record,
          key: "k2",
          sequence: 4,
          base: 1,
          deleted: true,
          body: "null",
        },
      ],
      { ...full, requests: 3 },
    ),
  ).toThrow("requests limit");
  expect(
    appendStreams(
      db,
      on,
      [
        {
          ...record,
          key: "k1",
          sequence: 4,
          base: 2,
          deleted: true,
          body: "null",
        },
      ],
      full,
    )[0]?.revision,
  ).toBe(3);
  expect(Number(db.get("SELECT bytes FROM stream_home")?.bytes)).toBeLessThan(
    stored,
  );
});

test("deleted records reject non-null bodies even at the stored byte limit", () => {
  const { db, write } = fixture();
  write(record);
  const stored = Number(db.get("SELECT bytes FROM stream_home")?.bytes);
  const full = {
    streams: 100,
    heads: 100,
    changeBytes: stored,
    requests: 100,
  };
  for (const body of ['"payload"', " null ", "{}"])
    expect(() =>
      appendStreams(
        db,
        on,
        [{ ...record, sequence: 2, base: 1, deleted: true, body }],
        full,
      ),
    ).toThrow("Deleted stream item cannot carry a body");
});

test("repeated updates of one record reclaim superseded rows and never hit the byte limit", () => {
  const { db, read } = fixture();
  const itemSize = Buffer.byteLength(JSON.stringify({ ...record, body: "0" }));
  const tight = {
    streams: 100,
    heads: 100,
    changeBytes: itemSize * 4,
    requests: 100,
  };
  let last: StreamItem = { ...record, body: "0" };
  const first = appendStreams(db, on, [last], tight)[0]!;
  for (let i = 1; i < 60; i++) {
    last = { ...record, sequence: i + 1, base: i, body: JSON.stringify(i) };
    appendStreams(db, on, [last], tight);
  }
  expect(
    Number(db.get("SELECT bytes FROM stream_home")?.bytes),
  ).toBeLessThanOrEqual(tight.changeBytes);
  expect(db.all("SELECT txSeq FROM stream_changes").length).toBeLessThanOrEqual(
    4,
  );
  expect(read().changes.at(-1)?.item).toEqual(last);
  expect(readStreams(db, first)).toEqual({
    restart: true,
    tombstoneWatermarkSeq: Number(
      db.get("SELECT floor FROM stream_home")?.floor,
    ),
  });
  expect(appendStreams(db, on, [last], tight)[0]?.txSeq).toBe(60);
});

test("reclaim keeps logs and live records, updates export state, and leaves homes under half untouched", () => {
  const { db, write, read } = fixture();
  const kept = { ...log, device: "l", sequence: 1, body: '"keep"' };
  const live = {
    ...record,
    key: "live",
    device: "v",
    sequence: 1,
    body: '"v"',
  };
  write(kept, live);
  const firstSuperseded = write({
    ...record,
    key: "churn",
    sequence: 1,
    body: '"a"',
  })[0]!;
  const beforeHalf = Number(db.get("SELECT bytes FROM stream_home")?.bytes);
  const spacious = {
    streams: 100,
    heads: 100,
    changeBytes: beforeHalf * 4,
    requests: 100,
  };
  appendStreams(
    db,
    on,
    [{ ...record, key: "churn", sequence: 2, base: 1, body: '"b"' }],
    spacious,
  );
  expect(read().tombstoneWatermarkSeq).toBe(0);
  expect(db.all("SELECT txSeq FROM stream_changes")).toHaveLength(4);
  const stateBefore = streamState(db);
  const afterEdit = Number(db.get("SELECT bytes FROM stream_home")?.bytes);
  const tight = {
    streams: 100,
    heads: 100,
    changeBytes: afterEdit + 1,
    requests: 100,
  };
  const finalItem = {
    ...record,
    key: "churn",
    sequence: 3,
    base: 2,
    body: '"c"',
  };
  appendStreams(db, on, [finalItem], tight);
  expect(streamState(db)).not.toBe(stateBefore);
  expect(read().tombstoneWatermarkSeq).toBeGreaterThanOrEqual(
    firstSuperseded.txSeq,
  );
  const items = read().changes.map((c) => c.item);
  expect(items).toContainEqual(kept);
  expect(items).toContainEqual(live);
  expect(items.at(-1)).toEqual(finalItem);
  expect(
    items.some(
      (i) => i.kind === "record" && i.key === "churn" && i.body === '"a"',
    ),
  ).toBe(false);
});

test("reclaim inside an append keeps rebuilds accurate when floor holds or rises", () => {
  const { db, write, read } = fixture();
  const a = { ...record, key: "a", sequence: 1, body: '"a1"' };
  const b = { ...record, key: "b", sequence: 2, body: '"b1"' };
  const c = { ...record, key: "c", sequence: 3, body: '"c1"' };
  const d = { ...record, key: "d", sequence: 4, body: '"d1"' };
  const e = { ...log, device: "l", sequence: 1, body: '"log"' };
  write(a, b, c, d, e);
  const stored = Number(db.get("SELECT bytes FROM stream_home")?.bytes);
  const a2 = { ...a, sequence: 5, base: 1, body: '"a2"' };
  const tight = {
    streams: 100,
    heads: 100,
    changeBytes: stored + Buffer.byteLength(JSON.stringify(a2)),
    requests: 100,
  };
  appendStreams(db, on, [a2], tight);
  const bDel = {
    ...b,
    sequence: 6,
    base: 1,
    deleted: true,
    body: "null",
  };
  appendStreams(db, on, [bDel], tight);
  const bPurge = { ...c, sequence: 7, base: 1, body: '"c2"' };
  appendStreams(db, on, [bPurge], tight);
  const floor1 = read().tombstoneWatermarkSeq;
  expect(floor1).toBeGreaterThanOrEqual(6);
  const page1 = read(undefined, 520);
  expect(page1.next.rebuildingFrom).toBe(floor1);
  const d2 = { ...d, sequence: 8, base: 1, body: '"d2"' };
  appendStreams(db, on, [d2], tight);
  expect(read().tombstoneWatermarkSeq).toBe(floor1);
  const rebuilt = [...page1.changes];
  let cursor = page1.next;
  for (;;) {
    const next = read(cursor, 520);
    rebuilt.push(...next.changes);
    if (!next.more) break;
    cursor = next.next;
  }
  const finalByKey = new Map<string, StreamItem>();
  for (const ch of rebuilt)
    if (ch.item.kind === "record") finalByKey.set(ch.item.key, ch.item);
  expect(finalByKey.get("a")?.body).toBe('"a2"');
  expect(finalByKey.has("b")).toBe(false);
  expect(finalByKey.get("c")?.body).toBe('"c2"');
  expect(finalByKey.get("d")?.body).toBe('"d2"');
  expect(rebuilt.some((ch) => ch.item.kind === "log")).toBe(true);
  const pageMid = read(undefined, 520);
  const dDel = { ...d, sequence: 9, base: 2, deleted: true, body: "null" };
  appendStreams(db, on, [dDel], tight);
  const afterDel = appendStreams(
    db,
    on,
    [{ ...a, sequence: 10, base: 2, body: '"a3"' }],
    tight,
  );
  expect(afterDel).toHaveLength(1);
  expect(readStreams(db, pageMid.next)).toEqual({
    restart: true,
    tombstoneWatermarkSeq: read().tombstoneWatermarkSeq,
  });
});

test("reclaim rolls back when a later check or limit fails in the same append", () => {
  let deletes = 0;
  const { db, write } = fixture((s) => {
    if (s.startsWith("DELETE FROM stream_changes")) deletes++;
  });
  const k1 = { ...record, key: "k1", sequence: 1, body: '"v1"' };
  const k2 = { ...record, key: "k2", sequence: 2, body: '"v2"' };
  const k1v2 = { ...record, key: "k1", sequence: 3, base: 1, body: '"v2"' };
  write(k1, k2, k1v2);
  const beforeRows = db.all("SELECT txSeq FROM stream_changes ORDER BY txSeq");
  const beforeHome = db.get("SELECT * FROM stream_home");
  const tight = {
    streams: 100,
    heads: 100,
    changeBytes: Number(beforeHome?.bytes) + 1,
    requests: 100,
  };
  deletes = 0;
  expect(() =>
    appendStreams(
      db,
      on,
      [{ ...record, key: "k2", sequence: 4, base: 0, body: '"conflict"' }],
      tight,
    ),
  ).toThrow(RevisionConflict);
  expect(deletes).toBeGreaterThan(0);
  expect(db.all("SELECT txSeq FROM stream_changes ORDER BY txSeq")).toEqual(
    beforeRows,
  );
  expect(db.get("SELECT * FROM stream_home")).toEqual(beforeHome);
  const tooSmall = {
    streams: 100,
    heads: 100,
    changeBytes: Number(beforeHome?.bytes) + 10,
    requests: 100,
  };
  deletes = 0;
  expect(() =>
    appendStreams(
      db,
      on,
      [
        {
          ...record,
          key: "k2",
          sequence: 4,
          base: 1,
          body: JSON.stringify("x".repeat(500)),
        },
      ],
      tooSmall,
    ),
  ).toThrow(StreamLimitError);
  expect(deletes).toBeGreaterThan(0);
  expect(db.all("SELECT txSeq FROM stream_changes ORDER BY txSeq")).toEqual(
    beforeRows,
  );
  expect(db.get("SELECT * FROM stream_home")).toEqual(beforeHome);
});

test("live records that fill the limit still fail with StreamLimitError", () => {
  let searches = 0;
  const { db, write } = fixture((s) => {
    if (s.startsWith("SELECT c.txSeq, c.item FROM stream_changes")) searches++;
  });
  write(
    {
      ...record,
      key: "k1",
      sequence: 1,
      body: JSON.stringify("x".repeat(256)),
    },
    {
      ...record,
      key: "k2",
      sequence: 2,
      body: JSON.stringify("y".repeat(256)),
    },
  );
  const stored = Number(db.get("SELECT bytes FROM stream_home")?.bytes);
  const full = {
    streams: 100,
    heads: 100,
    changeBytes: stored,
    requests: 100,
  };
  searches = 0;
  expect(() =>
    appendStreams(
      db,
      on,
      [{ ...record, key: "k3", sequence: 3, base: 0, body: '"z"' }],
      full,
    ),
  ).toThrow(StreamLimitError);
  expect(searches).toBe(1);
  expect(db.all("SELECT txSeq FROM stream_changes")).toHaveLength(2);
});

test("log-only store above half does not search for droppable rows", () => {
  let searches = 0;
  const { db, write } = fixture((s) => {
    if (s.startsWith("SELECT c.txSeq, c.item FROM stream_changes")) searches++;
  });
  write(
    ...Array.from({ length: 10 }, (_, i) => ({
      ...log,
      sequence: i + 1,
      body: JSON.stringify("l".repeat(100)),
    })),
  );
  const stored = Number(db.get("SELECT bytes FROM stream_home")?.bytes);
  const next = { ...log, sequence: 11, body: JSON.stringify("l".repeat(100)) };
  const nextSize = Buffer.byteLength(JSON.stringify(next));
  const limits = {
    ...STREAM_LIMITS,
    changeBytes: stored + nextSize + 100,
  };
  expect(stored).toBeGreaterThan(limits.changeBytes / 2);
  searches = 0;
  appendStreams(db, on, [next], limits);
  expect(searches).toBe(0);
});

test("reclaim drops to at most three quarters of the limit and the next append does not search", () => {
  let searches = 0;
  const { db, write } = fixture((s) => {
    if (s.startsWith("SELECT c.txSeq, c.item FROM stream_changes")) searches++;
  });
  const keepLog = {
    ...log,
    device: "l",
    body: JSON.stringify("k".repeat(400)),
  };
  for (let i = 0; i < 65; i++) write({ ...keepLog, sequence: i + 1 });
  const base = { ...record, body: JSON.stringify("v".repeat(200)) };
  for (let i = 0; i < 65; i++) write({ ...base, sequence: i + 1, base: i });
  const stored = Number(db.get("SELECT bytes FROM stream_home")?.bytes);
  const next = { ...base, sequence: 66, base: 65 };
  const limits = {
    ...STREAM_LIMITS,
    changeBytes: stored + 1,
  };
  searches = 0;
  appendStreams(db, on, [next], limits);
  expect(searches).toBeGreaterThan(0);
  expect(
    Number(db.get("SELECT bytes FROM stream_home")?.bytes),
  ).toBeLessThanOrEqual(Math.floor((limits.changeBytes * 3) / 4));
  searches = 0;
  appendStreams(db, on, [{ ...base, sequence: 67, base: 66 }], limits);
  expect(searches).toBe(0);
});

test("beforeWrite runs before epoch check and epoch mismatch writes or reclaims nothing", () => {
  let deletes = 0;
  const { db, write } = fixture((s) => {
    if (s.startsWith("DELETE FROM stream_changes")) deletes++;
  });
  const k1 = { ...record, key: "k1", sequence: 1, body: '"v1"' };
  const k1v2 = { ...record, key: "k1", sequence: 2, base: 1, body: '"v2"' };
  write(k1, k1v2);
  const beforeRows = db.all("SELECT txSeq FROM stream_changes ORDER BY txSeq");
  const beforeHome = db.get("SELECT * FROM stream_home");
  const tight = {
    streams: 100,
    heads: 100,
    changeBytes: Number(beforeHome?.bytes) + 10,
    requests: 100,
  };
  let checked = 0;
  expect(() =>
    appendStreams(
      db,
      on,
      [{ ...record, key: "k1", sequence: 3, base: 2, body: '"v3"' }],
      tight,
      () => {
        checked++;
        throw new Error("held");
      },
      "wrong-epoch",
    ),
  ).toThrow("held");
  expect(checked).toBe(1);
  expect(deletes).toBe(0);
  expect(() =>
    appendStreams(
      db,
      on,
      [{ ...record, key: "k1", sequence: 3, base: 2, body: '"v3"' }],
      tight,
      () => {
        checked++;
      },
      "wrong-epoch",
    ),
  ).toThrow(StreamInputError);
  expect(() =>
    appendStreams(
      db,
      on,
      [{ ...record, key: "k1", sequence: 3, base: 2, body: '"v3"' }],
      tight,
      undefined,
      "wrong-epoch",
    ),
  ).toThrow(EPOCH_CHANGED);
  expect(checked).toBe(2);
  expect(deletes).toBe(0);
  expect(db.all("SELECT txSeq FROM stream_changes ORDER BY txSeq")).toEqual(
    beforeRows,
  );
  expect(db.get("SELECT * FROM stream_home")).toEqual(beforeHome);
});

test("expected empty epoch creates home atomically and refuses when home already exists or on failure", () => {
  const { sql, db, read } = fixture();
  const emptyImage = sql.serialize();
  expect(read().next.epoch).toBe("");
  expect(sql.serialize()).toEqual(emptyImage);
  expect(() =>
    appendStreams(db, {}, [record], undefined, undefined, ""),
  ).toThrow("disabled");
  expect(sql.serialize()).toEqual(emptyImage);
  expect(() =>
    appendStreams(
      db,
      on,
      [record],
      undefined,
      () => {
        throw new Error("held");
      },
      "",
    ),
  ).toThrow("held");
  expect(db.all("SELECT name FROM sqlite_schema")).toEqual([]);
  expect(() =>
    appendStreams(
      db,
      on,
      [{ ...record, body: "[".repeat(65) + "]".repeat(65) }],
      undefined,
      undefined,
      "",
    ),
  ).toThrow(StreamInputError);
  expect(db.all("SELECT name FROM sqlite_schema")).toEqual([]);
  expect(() =>
    appendStreams(db, on, [record], undefined, undefined, "stale-epoch"),
  ).toThrow(EPOCH_CHANGED);
  expect(db.all("SELECT name FROM sqlite_schema")).toEqual([]);

  const first = appendStreams(db, on, [record], undefined, undefined, "");
  expect(first[0]?.epoch.length).toBeGreaterThan(0);
  expect(first[0]?.txSeq).toBe(1);
  const home = db.get("SELECT * FROM stream_home");
  expect(home?.epoch).toBe(first[0]?.epoch);
  expect(() =>
    appendStreams(
      db,
      on,
      [{ ...log, device: "other", sequence: 1 }],
      undefined,
      undefined,
      "",
    ),
  ).toThrow(EPOCH_CHANGED);
  expect(db.get("SELECT * FROM stream_home")).toEqual(home);
  expect(read().changes).toHaveLength(1);
});
test("rotation checks the format of a stream-only home", () => {
  const { db, sql, write } = fixture();
  write(record);
  const before = streamState(db);
  stampFormat(db, 99);
  const image = sql.serialize();
  expect(() => createV3Host().sync.rotateEpoch(db)).toThrow("older");
  expect(streamState(db)).toBe(before);
  expect(sql.serialize()).toEqual(image);
});
test("stream admission scales with the portable export budget", () => {
  expect(streamChangeBudget(EXPORT_BYTES)).toBe(STREAM_LIMITS.changeBytes);
  expect(streamChangeBudget(EXPORT_BYTES / 2)).toBe(
    STREAM_LIMITS.changeBytes / 2,
  );
});
