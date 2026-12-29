import type { SqlDatabase } from "../../src/ports/store.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { TABLE_PROBE } from "./store.ts";
import { initializeStreams, PAGE_BYTES } from "./stream-store.ts";
import type { Member } from "./v3-seal.ts";
import { digestBytes } from "../../src/core/config/pointer.ts";

const tables = [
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

export function* streamPages(db: SqlDatabase) {
  if (!streamState(db)) return;
  let lines: string[] = [];
  let size = 2;
  let ordinal = 0;
  const counts = tables.map(() => 0);
  const page = () => ({
    id: `stream:${ordinal++}`,
    body: "[" + lines.join(",") + "]",
  });
  for (const [index, table] of tables.entries()) {
    let cursor = 0;
    for (;;) {
      const rows = db.all(
        `SELECT rowid AS cursor,* FROM ${table} WHERE rowid>? ORDER BY rowid LIMIT 8`,
        [cursor],
      );
      if (!rows.length) break;
      for (const { cursor: next, ...row } of rows) {
        cursor = Number(next);
        counts[index]!++;
        const line = JSON.stringify([index, ...Object.values(row)]);
        const bytes = Buffer.byteLength(line) + 1;
        if (lines.length && size + bytes > PAGE_BYTES) {
          yield page();
          lines = [];
          size = 2;
        }
        lines.push(line);
        size += bytes;
      }
    }
  }
  const end = JSON.stringify([tables.length, ...counts]);
  if (lines.length && size + Buffer.byteLength(end) + 1 > PAGE_BYTES) {
    yield page();
    lines = [];
  }
  lines.push(end);
  yield page();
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
  let epoch: string | undefined;
  let [seen, done, last] = [false, false, -1];
  const counts = tables.map(() => 0);
  for (const member of members) {
    if (!member.id.startsWith("stream:")) continue;
    seen = true;
    const body = read(member.id);
    if (!body || digestBytes(body) !== member.hash) throw invalidStream();
    let rows: unknown;
    try {
      rows = JSON.parse(body);
    } catch {
      throw invalidStream();
    }
    if (!Array.isArray(rows) || !rows.length) throw invalidStream();
    for (const row of rows) {
      if (
        done ||
        !Array.isArray(row) ||
        !row.every(
          (v: unknown) =>
            typeof v === "string" || Number.isSafeInteger(v) || v === null,
        )
      )
        throw invalidStream();
      const [index, ...values] = row as (string | number | null)[];
      if (typeof index !== "number") throw invalidStream();
      if (index === tables.length) {
        if (
          epoch === undefined ||
          values.length !== tables.length ||
          !counts.every((n, i) => values[i] === n)
        )
          throw invalidStream();
        done = true;
        continue;
      }
      const shape =
        index === 4 && values.length === 6 ? "snsnno" : shapes[index];
      if (
        !shape ||
        index < last ||
        values.length !== shape.length ||
        !values.every((v, i) => fits(v, shape[i]!))
      )
        throw invalidStream();
      last = index;
      counts[index]!++;
      if (index === 0) {
        if (epoch !== undefined || Number(values[2]) > Number(values[1]))
          throw invalidStream();
        epoch = String(values[0]);
        initializeStreams(db);
        db.exec("ALTER TABLE stream_requests ADD COLUMN epoch TEXT");
        db.run(
          "UPDATE stream_home SET txSeq=?, floor=?, owner=?, bytes=?",
          values.slice(1),
        );
      } else {
        if (epoch === undefined) throw invalidStream();
        if (index === 4) values[5] ??= epoch;
        try {
          db.run(
            `INSERT INTO ${tables[index]} VALUES (${values.map(() => "?").join()})`,
            values,
          );
        } catch (error) {
          if (isConstraint(error)) throw invalidStream();
          throw error;
        }
      }
    }
  }
  if (seen && !done) throw invalidStream();
}
