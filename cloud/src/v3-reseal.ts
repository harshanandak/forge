import type { SqlDatabase, SqlValue } from "../../src/ports/store.ts";
import { COMMITS, PAGE_BYTES, PAGES } from "./v3-store.ts";
import { sealBody } from "./v3-rows.ts";

export const RESEAL_ROW_LIMIT = 16;
export const RESEAL_BYTE_LIMIT = PAGE_BYTES;

const PAGE_KIND = "page";
const COMMIT_KIND = "commit";
const TEXT_CANDIDATES = `WITH candidates AS (SELECT kind, id, sequence, body, length(CAST(body AS BLOB)) AS bytes FROM (SELECT '${PAGE_KIND}' AS kind, id, 0 AS sequence, body FROM ${PAGES} WHERE typeof(body)='text' UNION ALL SELECT '${COMMIT_KIND}' AS kind, '' AS id, sequence, body FROM ${COMMITS} WHERE typeof(body)='text')), ordered AS (SELECT candidates.*, row_number() OVER (ORDER BY CASE kind WHEN '${PAGE_KIND}' THEN 0 ELSE 1 END, id, sequence) AS position, sum(bytes) OVER (ORDER BY CASE kind WHEN '${PAGE_KIND}' THEN 0 ELSE 1 END, id, sequence ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running FROM candidates) SELECT kind, id, sequence, body, bytes FROM ordered WHERE position=1 OR running<=${RESEAL_BYTE_LIMIT} ORDER BY position LIMIT ${RESEAL_ROW_LIMIT}`;

type Candidate = {
  readonly kind: string;
  readonly id: string;
  readonly sequence: number;
  readonly body: SqlValue;
  readonly bytes: number;
};

export function plaintextRowsRemain(db: SqlDatabase): boolean {
  return (
    db.get(`SELECT 1 FROM ${PAGES} WHERE typeof(body)='text' LIMIT 1`) !==
      undefined ||
    db.get(`SELECT 1 FROM ${COMMITS} WHERE typeof(body)='text' LIMIT 1`) !==
      undefined
  );
}

export function resealPlaintextRows(db: SqlDatabase): boolean {
  return db.transaction(() => {
    const rows = db.all(TEXT_CANDIDATES) as readonly Candidate[];
    let bytes = 0;
    let picked = 0;
    for (const row of rows) {
      if (picked > 0 && bytes + row.bytes > RESEAL_BYTE_LIMIT) break;
      if (typeof row.body !== "string") continue;
      bytes += row.bytes;
      picked += 1;
      const kind = row.kind === PAGE_KIND ? PAGE_KIND : COMMIT_KIND;
      const bindingId = kind === PAGE_KIND ? row.id : String(row.sequence);
      const sealed = sealBody(db, kind, bindingId, row.body);
      if (kind === PAGE_KIND)
        db.run(
          `UPDATE ${PAGES} SET body=? WHERE id=? AND typeof(body)='text'`,
          [sealed, row.id],
        );
      else
        db.run(
          `UPDATE ${COMMITS} SET body=? WHERE sequence=? AND typeof(body)='text'`,
          [sealed, row.sequence],
        );
    }
    return plaintextRowsRemain(db);
  });
}
