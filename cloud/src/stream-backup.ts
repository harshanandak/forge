import type { SqlDatabase } from "../../src/ports/store.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { TABLE_PROBE } from "./store.ts";
import { initializeStreams, PAGE_BYTES } from "./stream-store.ts";
import type { Member } from "./v3-seal.ts";
import { digestBytes } from "../../src/core/config/pointer.ts";

export const STREAM_TABLES = [
  "stream_home",
  "stream_kinds",
  "stream_changes",
  "stream_heads",
  "stream_requests",
];
const shapes = ["snnon", "ss", "nssnn", "ssnnn", "snsnn"];
const fits = (v: unknown, t: string) =>
  t === "s"
    ? typeof v === "string"
    : t === "o"
      ? v === null || typeof v === "string"
      : typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isConstraint = (e: unknown) =>
  e instanceof Error &&
  (String((e as { code?: unknown }).code).includes("SQLITE_CONSTRAINT") ||
    /unique constraint|constraint failed/i.test(e.message));

export const streamState = (db: SqlDatabase) =>
  db.get(TABLE_PROBE, ["stream_home"])
    ? JSON.stringify(db.get("SELECT * FROM stream_home"))
    : undefined;

export const streamTableCount = (db: SqlDatabase) =>
  db.all(
    `SELECT name FROM sqlite_schema WHERE type='table' AND name IN (${STREAM_TABLES.map(() => "?").join()})`,
    STREAM_TABLES,
  ).length;

export function* streamRows(db: SqlDatabase): Generator<[number, unknown[]]> {
  for (const [index, table] of STREAM_TABLES.entries()) {
    let cursor = 0;
    for (;;) {
      const rows = db.all(
        `SELECT rowid AS cursor,* FROM ${table} WHERE rowid>? ORDER BY rowid LIMIT 8`,
        [cursor],
      );
      if (!rows.length) break;
      for (const { cursor: next, ...row } of rows) {
        cursor = Number(next);
        yield [index, Object.values(row)];
      }
    }
  }
}

export function* streamPages(db: SqlDatabase) {
  if (!streamState(db)) return;
  let lines: string[] = [];
  let size = 2;
  let ordinal = 0;
  const counts = STREAM_TABLES.map(() => 0);
  const page = () => ({
    id: `stream:${ordinal++}`,
    body: "[" + lines.join(",") + "]",
  });
  for (const [index, values] of streamRows(db)) {
    counts[index]!++;
    const line = JSON.stringify([index, ...values]);
    const bytes = Buffer.byteLength(line) + 1;
    if (lines.length && size + bytes > PAGE_BYTES) {
      yield page();
      lines = [];
      size = 2;
    }
    lines.push(line);
    size += bytes;
  }
  const end = JSON.stringify([STREAM_TABLES.length, ...counts]);
  if (lines.length && size + Buffer.byteLength(end) + 1 > PAGE_BYTES) {
    yield page();
    lines = [];
  }
  lines.push(end);
  yield page();
}

export interface StreamCheckState {
  epoch: string | undefined;
  done: boolean;
  last: number;
  readonly counts: number[];
}

export const newStreamCheckState = (): StreamCheckState => ({
  epoch: undefined,
  done: false,
  last: -1,
  counts: STREAM_TABLES.map(() => 0),
});

export function visitStreamPage(
  body: string,
  state: StreamCheckState,
  reject: () => never,
  visit: (
    index: number,
    values: (string | number | null)[],
    epoch: string,
  ) => void,
) {
  let rows: unknown;
  try {
    rows = JSON.parse(body);
  } catch {
    reject();
  }
  if (!Array.isArray(rows) || !rows.length) reject();
  for (const row of rows) {
    if (
      state.done ||
      !Array.isArray(row) ||
      !row.every(
        (v: unknown) =>
          typeof v === "string" || Number.isSafeInteger(v) || v === null,
      )
    )
      reject();
    const [index, ...values] = row as (string | number | null)[];
    if (typeof index !== "number") reject();
    if (index === STREAM_TABLES.length) {
      if (
        state.epoch === undefined ||
        values.length !== STREAM_TABLES.length ||
        !state.counts.every((n, i) => values[i] === n)
      )
        reject();
      state.done = true;
      continue;
    }
    const shape = index === 4 && values.length === 6 ? "snsnno" : shapes[index];
    if (
      !shape ||
      index < state.last ||
      values.length !== shape.length ||
      !values.every((v, i) => fits(v, shape[i]!))
    )
      reject();
    state.last = index;
    state.counts[index]!++;
    if (index === 0) {
      if (state.epoch !== undefined || Number(values[2]) > Number(values[1]))
        reject();
      state.epoch = String(values[0]);
      visit(index, values, state.epoch);
    } else {
      if (state.epoch === undefined) reject();
      visit(index, values, state.epoch);
    }
  }
}

export function invalidStream() {
  return new ForgeFailure({
    code: "RESTORE_INVALID_ROW",
    message: "Missing or damaged stream backup page",
    retry: "never",
  });
}

export function restoreStreams(
  db: SqlDatabase,
  members: readonly Member[],
  read: (id: string) => string | undefined,
) {
  const state = newStreamCheckState();
  let seen = false;
  const reject = (): never => {
    throw invalidStream();
  };
  for (const member of members) {
    if (!member.id.startsWith("stream:")) continue;
    seen = true;
    const body = read(member.id);
    if (!body || digestBytes(body) !== member.hash) throw invalidStream();
    visitStreamPage(body, state, reject, (index, values, epoch) => {
      if (index === 0) {
        initializeStreams(db);
        db.exec("ALTER TABLE stream_requests ADD COLUMN epoch TEXT");
        db.run(
          "UPDATE stream_home SET txSeq=?, floor=?, owner=?, bytes=?",
          values.slice(1),
        );
      } else {
        if (index === 4) values[5] ??= epoch;
        try {
          db.run(
            `INSERT INTO ${STREAM_TABLES[index]} VALUES (${values.map(() => "?").join()})`,
            values,
          );
        } catch (error) {
          if (isConstraint(error)) reject();
          throw error;
        }
      }
    });
  }
  if (seen && !state.done) throw invalidStream();
}
