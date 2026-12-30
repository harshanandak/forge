import { HOSTED_ROUTING_KIND } from "./hosted-routing-schema.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import {
  COMMITS,
  HOSTED_ROUTING_TABLE,
  PAGE_BYTES,
  PAGES,
} from "./v3-store.ts";
import { sealBody } from "./v3-rows.ts";

export const RESEAL_ROW_LIMIT = 16;
export const RESEAL_BYTE_LIMIT = PAGE_BYTES;
export { HOSTED_ROUTING_KIND };

const TABLES = [
  { table: PAGES, key: "id", kind: "page" },
  { table: COMMITS, key: "sequence", kind: "commit" },
  { table: HOSTED_ROUTING_TABLE, key: "id", kind: HOSTED_ROUTING_KIND },
] as const;

const localTables = (db: SqlDatabase) =>
  TABLES.filter(
    ({ table }) =>
      db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", [
        table,
      ]) !== undefined,
  );

export function plaintextRowsRemain(db: SqlDatabase): boolean {
  return localTables(db).some(
    ({ table }) =>
      db.get(`SELECT 1 FROM ${table} WHERE typeof(body)='text' LIMIT 1`) !==
      undefined,
  );
}

export function resealPlaintextRows(db: SqlDatabase): boolean {
  return db.transaction(() => {
    let bytes = 0;
    let picked = 0;
    for (const { table, key, kind } of localTables(db)) {
      const rows = db.all(
        `SELECT ${key} AS key, length(CAST(body AS BLOB)) AS bytes FROM ${table} WHERE typeof(body)='text' ORDER BY ${key} LIMIT ?`,
        [RESEAL_ROW_LIMIT - picked],
      );
      for (const row of rows) {
        bytes += Number(row.bytes);
        if (picked > 0 && bytes > RESEAL_BYTE_LIMIT) return true;
        picked += 1;
        const body = db.get(
          `SELECT body FROM ${table} WHERE ${key}=? AND typeof(body)='text'`,
          [row.key!],
        )?.body;
        if (typeof body !== "string") continue;
        db.run(
          `UPDATE ${table} SET body=? WHERE ${key}=? AND typeof(body)='text'`,
          [sealBody(db, kind, String(row.key), body), row.key!],
        );
      }
      if (picked >= RESEAL_ROW_LIMIT) return plaintextRowsRemain(db);
    }
    return plaintextRowsRemain(db);
  });
}
