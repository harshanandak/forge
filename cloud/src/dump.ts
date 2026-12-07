import { ForgeFailure } from "../../src/contract/failure.ts";
import { storageFailure } from "./storage-failure.ts";
import { canonicalJson, isObject } from "../../src/core/config/pointer.ts";
import {
  RestoreConsistencyFailure,
  verifyEventDerivedState,
  type NumberedSummary,
  type StateOwner,
} from "../../src/core/state/index.ts";
import {
  parseRestoreJson,
  withinRestoreBudget,
} from "../../src/core/state/restore-json.ts";
import {
  validateForgeError,
  validateLeaseRecord,
  validateStateRecord,
  validateStateEvent,
} from "../../src/generated/validators.ts";
import type { StateRecord, StateEvent } from "../../src/generated/types.ts";
import type { SqlDatabase, SqlRow } from "../../src/ports/store.ts";
import { versioned } from "./issue-request-id.ts";
import {
  assertNoCheckpoint,
  checkpointTables,
} from "../../src/core/state/checkpoint.ts";
import { readOnlyStore, type DurableStorage } from "./store.ts";
import { assertNoEvidence, EVIDENCE_RECEIPTS } from "./evidence-receipts.ts";
import {
  usageStatements,
  requestAgeStatements,
  assertRetentionAuthority,
} from "../../src/core/state/migrations.ts";

export const DUMP_FORMAT = "forge-cloud-dump/2";
export const COMMAND_RECEIPTS = "domain_cloud_command_receipts";
export const DENIAL_BARRIER_ID = "denial-capacity";
export const EXPORT_STATE = "domain_cloud_export";

const TABLES: Record<string, { columns: string[]; dumpOrderKeys: string[] }> = {
  state_records: {
    columns: ["namespace", "key", "revision", "body"],
    dumpOrderKeys: ["namespace", "key"],
  },
  state_events: {
    columns: ["sequence", "namespace", "key", "body"],
    dumpOrderKeys: ["sequence"],
  },
  state_leases: {
    columns: ["namespace", "subject", "generation", "body"],
    dumpOrderKeys: ["namespace", "subject"],
  },
  state_requests: {
    columns: ["namespace", "request_id", "fingerprint", "result"],
    dumpOrderKeys: ["namespace", "request_id"],
  },
  domain_cloud_requests: {
    columns: ["request_id", "fingerprint", "outcome", "result", "created_at"],
    dumpOrderKeys: ["request_id"],
  },
  [COMMAND_RECEIPTS]: {
    columns: [
      "request_id",
      "fingerprint",
      "outcome",
      "result",
      "created_at",
      "expires_at",
    ],
    dumpOrderKeys: ["request_id"],
  },
};

export const PAGE_FORMAT = "forge-cloud-dump-page/2";

export const DUMP_MIGRATION = {
  id: "005_cloud_command_receipts",
  statements: [
    `CREATE TABLE ${COMMAND_RECEIPTS} (request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, outcome TEXT NOT NULL, result TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`,
    `CREATE INDEX command_receipts_expiry ON ${COMMAND_RECEIPTS} (expires_at, request_id)`,
    `CREATE TABLE ${EXPORT_STATE} (id INTEGER PRIMARY KEY CHECK(id=1), epoch TEXT NOT NULL, revision INTEGER NOT NULL)`,
    `INSERT INTO ${EXPORT_STATE} VALUES (1, lower(hex(randomblob(16))), 0)`,
    ...Object.keys(TABLES).flatMap((table) =>
      ["INSERT", "UPDATE", "DELETE"].map(
        (action) =>
          `CREATE TRIGGER export_${table}_${action.toLowerCase()} AFTER ${action} ON ${table} BEGIN UPDATE ${EXPORT_STATE} SET revision=revision+1 WHERE id=1; END`,
      ),
    ),
  ],
};

export const IMPORT_MIGRATION = {
  id: "006_cloud_imported_receipts",
  statements: [
    `ALTER TABLE ${COMMAND_RECEIPTS} ADD COLUMN imported INTEGER NOT NULL DEFAULT 0 CHECK(imported IN (0, 1))`,
    `UPDATE ${COMMAND_RECEIPTS} SET imported=1`,
    `CREATE INDEX command_receipts_live ON ${COMMAND_RECEIPTS} (imported, expires_at)`,
  ],
};

export const CLOUD_USAGE_COLUMNS = Object.fromEntries(
  Object.entries(TABLES)
    .filter(([table]) => table.startsWith("domain_"))
    .map(([table, value]) => [table, value.columns]),
);
export const RETENTION_MIGRATION = {
  id: "010_cloud_retention",
  statements: [
    ...requestAgeStatements("domain_cloud_requests"),
    ...usageStatements({
      ...CLOUD_USAGE_COLUMNS,
      domain_cloud_requests: TABLES.domain_cloud_requests!.columns.filter(
        (column) => column !== "created_at",
      ),
    }),
  ],
};

export const REQUEST_AGE_DUMP_MIGRATION = {
  id: "011_cloud_request_age_dump",
  statements: [
    ...["insert", "update", "delete"].map(
      (action) => `DROP TRIGGER usage_domain_cloud_requests_${action}`,
    ),
    "DELETE FROM state_usage WHERE table_name='domain_cloud_requests'",
    ...usageStatements({
      domain_cloud_requests: TABLES.domain_cloud_requests!.columns,
    }),
  ],
};

const DUMP_FORMAT_DEPTH = 4;
const MAX_ROWS_PER_TABLE = 10_000;
const DEFAULT_MAX_ROWS = 30_000;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const MAX_VALUE_LENGTH = 262_144;
const MAX_TEXT_BYTES = 8 * 1024 * 1024;
const WIDE_COLUMNS = [
  "state_records.body",
  "state_events.body",
  "state_requests.fingerprint",
  "state_requests.result",
  `${COMMAND_RECEIPTS}.result`,
];
const valueLimit = (table: string, column: string): number =>
  WIDE_COLUMNS.includes(`${table}.${column}`)
    ? MAX_TEXT_BYTES
    : MAX_VALUE_LENGTH;
const CURSOR_SKELETON_CHARS = 47;
const CURSOR_WATERMARK_CHARS = 52;
const MAX_CURSOR_LENGTH =
  CURSOR_SKELETON_CHARS + 2 * 6 * MAX_VALUE_LENGTH + CURSOR_WATERMARK_CHARS;
const WATERMARK = /^(?:[a-f0-9]{32}\.\d{1,19})?$/;
const encoder = new TextEncoder();
const byteLength = (value: unknown): number =>
  encoder.encode(JSON.stringify(value)).length;
const WHOLE_DUMP_STORED_BYTES = 3 * 1024 * 1024;
const READ_BATCH_ROWS = 16;

export interface Limits {
  readonly pageBytes: number;
  readonly maxBytes: number;
  readonly maxRows: number;
}
export function limitsFrom(env: unknown): Limits {
  const vars = (env ?? {}) as Record<string, unknown>;
  const read = (name: string, fallback: number): number => {
    const value = Number(vars[name]);
    return Number.isSafeInteger(value) && value > 0
      ? Math.min(value, fallback)
      : fallback;
  };
  return {
    pageBytes: read("DUMP_PAGE_BYTES", 4 * 1024 * 1024),
    maxBytes: read("DUMP_MAX_BYTES", DEFAULT_MAX_BYTES),
    maxRows: read("DUMP_MAX_ROWS", DEFAULT_MAX_ROWS),
  };
}

type Row = Record<string, string | number>;
type Key = (string | number)[];
export interface Dump {
  format: string;
  tables: Record<string, Row[]>;
}
export interface Page extends Dump {
  page: number;
  last: boolean;
  next: string | null;
}
interface Cursor {
  p: number; // page number
  t: number; // table index
  k: Key | null; // last key written in that table
  w: string; // the project's write watermark when page 0 was cut
}

const invalid = (message: string): ForgeFailure =>
  new ForgeFailure({ code: "INPUT_INVALID", message, retry: "never" });
const emptyTables = (): Record<string, Row[]> =>
  Object.fromEntries(Object.keys(TABLES).map((table) => [table, []]));
const counts = (tables: Record<string, Row[]>): Record<string, number> =>
  Object.fromEntries(
    Object.entries(tables).map(([table, rows]) => [table, rows.length]),
  );

export const DUMP_USAGE_SQL = Object.entries(TABLES).map(
  ([table, { columns }]) =>
    `SELECT COUNT(*) AS n, COALESCE(SUM(${columns.map((column) => `LENGTH(CAST(${column} AS BLOB))`).join(" + ")}), 0) AS bytes FROM ${table}`,
);
const AGE_COLUMN =
  "SELECT 1 FROM pragma_table_info('domain_cloud_requests') WHERE name='created_at'";
const REQUEST_USAGE = Object.keys(TABLES).indexOf("domain_cloud_requests");
const LEGACY_REQUEST_USAGE = DUMP_USAGE_SQL[REQUEST_USAGE]!.replace(
  "LENGTH(CAST(created_at AS BLOB))",
  "1",
);
const DUMP_USAGE_COUNTERS =
  "SELECT table_name, rows AS n, bytes FROM state_usage";
export const DUMP_USAGE_READS = [
  ...DUMP_USAGE_SQL,
  DUMP_USAGE_COUNTERS,
  AGE_COLUMN,
  LEGACY_REQUEST_USAGE,
];
const selectedColumns = (table: string): string =>
  table === "domain_cloud_requests" ? "*" : TABLES[table]!.columns.join(", ");
const REQUEST_CLOCK_SKEW_MS = 60_000;
const validRequestAge = (age: unknown, now: number): boolean =>
  typeof age === "number" &&
  Number.isSafeInteger(age) &&
  age >= 0 &&
  age - now <= REQUEST_CLOCK_SKEW_MS;

export function dumpStore(storage: DurableStorage): SqlDatabase {
  const statements = [
    ...DUMP_USAGE_READS,
    "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
    ...[...Object.keys(checkpointTables), EVIDENCE_RECEIPTS].map(
      (table) => `SELECT 1 FROM ${table} LIMIT 1`,
    ),
    `SELECT epoch, revision FROM ${EXPORT_STATE} WHERE id=1`,
    ...Object.entries(TABLES).flatMap(([table, { dumpOrderKeys }]) =>
      [false, true].map(
        (after) =>
          `SELECT ${selectedColumns(table)} FROM ${table}${after ? ` WHERE (${dumpOrderKeys.join(", ")}) > (${dumpOrderKeys.map(() => "?").join(", ")})` : ""} ORDER BY ${dumpOrderKeys.join(", ")} LIMIT ${READ_BATCH_ROWS}`,
      ),
    ),
  ];
  const db = readOnlyStore(storage, "state_records", statements);
  if (db === undefined)
    throw new ForgeFailure({
      code: "UNAVAILABLE",
      message: "Project maintenance is required",
      retry: "never",
    });
  return db;
}

export function dumpUsage(
  db: SqlDatabase | undefined,
  limits: Limits,
  counters = false,
) {
  const counted =
    counters && db !== undefined
      ? new Map(db.all(DUMP_USAGE_COUNTERS).map((r) => [r.table_name, r]))
      : undefined;
  const rows: Record<string, number> = {};
  let bytes = 0;
  for (const [index, table] of Object.keys(TABLES).entries()) {
    const found =
      db === undefined
        ? { n: 0, bytes: 0 }
        : counted
          ? counted.get(table)
          : db.get(
              index === REQUEST_USAGE && !db.get(AGE_COLUMN)
                ? LEGACY_REQUEST_USAGE
                : DUMP_USAGE_SQL[index]!,
            );
    const n = Number(found?.n),
      size = Number(found?.bytes);
    if (
      !Number.isSafeInteger(n) ||
      n < 0 ||
      !Number.isSafeInteger(size) ||
      size < 0
    )
      throw new ForgeFailure({
        code: "UNAVAILABLE",
        message: "Dump usage is unavailable",
        retry: "safe",
      });
    rows[table] = n;
    bytes += size;
  }
  const warnings: {
    code: "DUMP_CAPACITY";
    resource: string;
    used: number;
    limit: number;
  }[] = [];
  for (const [resource, used] of Object.entries(rows))
    if (used >= Math.ceil(limits.maxRows * 0.7))
      warnings.push({
        code: "DUMP_CAPACITY",
        resource,
        used,
        limit: limits.maxRows,
      });
  if (bytes >= Math.ceil(limits.maxBytes * 0.7))
    warnings.push({
      code: "DUMP_CAPACITY",
      resource: "bytes",
      used: bytes,
      limit: limits.maxBytes,
    });
  return {
    rows,
    bytes,
    limits: { maxRows: limits.maxRows, maxBytes: limits.maxBytes },
    warnings,
  };
}

function assertLimitsBeforeLoadingRows(
  db: SqlDatabase,
  limits: Limits,
  code: string,
  what: string,
  maxBytes = limits.maxBytes,
  hint = "",
): void {
  const { rows, bytes } = dumpUsage(db, limits);
  for (const [table, n] of Object.entries(rows)) {
    if (n > limits.maxRows)
      throw new ForgeFailure({
        code,
        message: `${table} has ${n} rows, over the ${limits.maxRows} row limit.`,
        retry: "never",
      });
  }
  if (bytes > maxBytes)
    throw new ForgeFailure({
      code,
      message: `${what} holds ${bytes} bytes, over the ${maxBytes} byte limit.${hint}`,
      retry: "never",
    });
}

function rowOf(table: string, row: SqlRow): Row {
  return Object.fromEntries(
    TABLES[table]!.columns.map((column) => {
      let value = row[column];
      if (table === "domain_cloud_requests" && column === "created_at") {
        if (!(column in row)) value = 0;
        else if (
          typeof value === "bigint" &&
          Number.isSafeInteger(Number(value))
        )
          value = Number(value);
      }
      if (
        (typeof value === "string" &&
          value.length <= valueLimit(table, column)) ||
        (typeof value === "number" && Number.isSafeInteger(value))
      )
        return [column, value];
      throw new ForgeFailure({
        code: "DUMP_UNSAFE_VALUE",
        message: `${table}.${column} holds a value that is not a string (up to ${valueLimit(table, column)} characters) or a safe integer`,
        retry: "never",
      });
    }),
  );
}

function* streamRowsInDumpOrder(
  db: SqlDatabase,
  from: number,
  after: Key | null,
): Generator<{ table: number; row: Row }> {
  const names = Object.keys(TABLES);
  let key = after;
  for (let t = from; t < names.length; t += 1, key = null) {
    const table = names[t]!;
    const { dumpOrderKeys } = TABLES[table]!;
    for (;;) {
      const found = db.all(
        `SELECT ${selectedColumns(table)} FROM ${table}${key === null ? "" : ` WHERE (${dumpOrderKeys.join(", ")}) > (${dumpOrderKeys.map(() => "?").join(", ")})`} ORDER BY ${dumpOrderKeys.join(", ")} LIMIT ${READ_BATCH_ROWS}`,
        key ?? [],
      );
      for (const stored of found) {
        const row = rowOf(table, stored);
        yield { table: t, row };
        key = dumpOrderKeys.map((column) => row[column]!);
      }
      if (found.length < READ_BATCH_ROWS) break;
    }
  }
}

export function dumpOf(db: SqlDatabase | undefined, limits?: Limits): Dump {
  if (db === undefined) return { format: DUMP_FORMAT, tables: emptyTables() };
  assertNoCheckpoint(db);
  assertNoEvidence(db);
  if (limits !== undefined)
    assertLimitsBeforeLoadingRows(
      db,
      limits,
      "DUMP_TOO_LARGE",
      "The project",
      Math.min(limits.maxBytes, WHOLE_DUMP_STORED_BYTES),
      " Dump it in pages with GET dump?cursor=start.",
    );
  const tables = emptyTables();
  const names = Object.keys(TABLES);
  let sent =
    limits === undefined ? 0 : byteLength({ format: DUMP_FORMAT, tables });
  for (const { table, row } of streamRowsInDumpOrder(db, 0, null)) {
    const rows = tables[names[table]!]!;
    if (rows.length >= MAX_ROWS_PER_TABLE)
      throw new ForgeFailure({
        code: "DUMP_TOO_LARGE",
        message: `${names[table]} has more than ${MAX_ROWS_PER_TABLE} rows`,
        retry: "never",
      });
    if (limits !== undefined)
      sent += byteLength(row) + (rows.length > 0 ? 1 : 0);
    if (sent > MAX_TEXT_BYTES)
      throw new ForgeFailure({
        code: "DUMP_TOO_LARGE",
        message: `The dump is over the ${MAX_TEXT_BYTES} byte restore body once escaped. Dump it in pages with GET dump?cursor=start.`,
        retry: "never",
      });
    rows.push(row);
  }
  return { format: DUMP_FORMAT, tables };
}

function parseCursor(text: string): Cursor {
  if (text === "start") return { p: 0, t: 0, k: null, w: "" };
  const bad = (): ForgeFailure =>
    invalid("The cursor must be start or a cursor a page returned");
  if (text.length > MAX_CURSOR_LENGTH) throw bad();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw bad();
  }
  const cursor = value as Record<string, unknown> | null;
  if (
    cursor === null ||
    typeof cursor !== "object" ||
    Object.keys(cursor).sort().join() !== "k,p,t,w" ||
    !Number.isSafeInteger(cursor.p) ||
    (cursor.p as number) < 0 ||
    typeof cursor.w !== "string" ||
    !WATERMARK.test(cursor.w) ||
    !Number.isSafeInteger(cursor.t) ||
    (cursor.t as number) < 0
  )
    throw bad();
  const table = Object.values(TABLES)[cursor.t as number];
  if (
    table === undefined ||
    (cursor.p === 0 && (cursor.t !== 0 || cursor.k !== null)) ||
    (cursor.k !== null &&
      (!Array.isArray(cursor.k) ||
        cursor.k.length !== table.dumpOrderKeys.length ||
        cursor.k.some((part: unknown, index) =>
          table.dumpOrderKeys[index] === "sequence"
            ? !Number.isSafeInteger(part)
            : typeof part !== "string" || part.length > MAX_VALUE_LENGTH,
        )))
  )
    throw bad();
  return cursor as unknown as Cursor;
}

function exportWatermark(db: SqlDatabase): string {
  const row = db.get(`SELECT epoch, revision FROM ${EXPORT_STATE} WHERE id=1`)!;
  return `${String(row.epoch)}.${String(row.revision).padStart(19, "0")}`;
}

const pageOf = (
  page: number,
  tables: Record<string, Row[]>,
  next: Cursor | null,
): Page => ({
  format: PAGE_FORMAT,
  page,
  last: next === null,
  next: next === null ? null : JSON.stringify(next),
  tables,
});

export function dumpPage(
  db: SqlDatabase | undefined,
  cursorText: string,
  limits: Limits,
): Page {
  const from = parseCursor(cursorText);
  const tables = emptyTables();
  const budget = Math.min(limits.pageBytes, MAX_TEXT_BYTES);
  const tooLarge = (what: string): ForgeFailure =>
    new ForgeFailure({
      code: "DUMP_TOO_LARGE",
      message: `${what} is over the ${budget} byte page limit.`,
      retry: "never",
    });
  const empty = (): Page => {
    const page = pageOf(from.p, tables, null);
    if (byteLength(page) > budget) throw tooLarge("A page envelope");
    return page;
  };
  if (db === undefined) return empty();
  assertNoCheckpoint(db);
  assertNoEvidence(db);
  const now = exportWatermark(db);
  assertLimitsBeforeLoadingRows(db, limits, "DUMP_TOO_LARGE", "The project");
  if (from.p !== 0 && from.w !== now)
    throw new ForgeFailure({
      code: "DUMP_CHANGED",
      message:
        "The project changed during the export; start again from cursor=start",
      retry: "never",
    });
  const names = Object.keys(TABLES);
  const bare = emptyTables();
  let used = 0; // bytes of the rows and the commas between them
  let next: Cursor = { p: from.p + 1, t: from.t, k: from.k, w: now };
  const rows = streamRowsInDumpOrder(db, from.t, from.k);
  for (let step = rows.next(); !step.done;) {
    const { table, row } = step.value;
    const after = rows.next();
    const list = tables[names[table]!]!;
    const here: Cursor = {
      p: from.p + 1,
      t: table,
      k: TABLES[names[table]!]!.dumpOrderKeys.map((column) => row[column]!),
      w: now,
    };
    const added = byteLength(row) + (list.length > 0 ? 1 : 0);
    if (
      byteLength(pageOf(from.p, bare, after.done ? null : here)) +
        used +
        added >
      budget
    ) {
      if (used === 0) throw tooLarge("A row with its page envelope");
      return pageOf(from.p, tables, next);
    }
    list.push(row);
    used += added;
    next = here;
    step = after;
  }
  return used === 0 ? empty() : pageOf(from.p, tables, null);
}

function refuseNestingBeyondDumpFormat(text: string): void {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (char === "\\") i += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "{" || char === "[") {
      depth += 1;
      if (depth > DUMP_FORMAT_DEPTH)
        throw invalid(`The dump nests deeper than ${DUMP_FORMAT_DEPTH} levels`);
    } else if (char === "}" || char === "]") depth -= 1;
  }
}

export function parseDump(text: string): Dump | Page {
  const restoreNow = Date.now();
  if (
    text.length > MAX_TEXT_BYTES ||
    (text.length * 3 > MAX_TEXT_BYTES &&
      encoder.encode(text).length > MAX_TEXT_BYTES)
  )
    throw invalid(`The dump is over ${MAX_TEXT_BYTES} bytes`);
  refuseNestingBeyondDumpFormat(text);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalid("The dump must be JSON");
  }
  const document = parsed as Record<string, unknown> | null;
  if (document === null || typeof document !== "object")
    throw invalid("The dump must be a JSON object");
  const old =
    document.format === "forge-cloud-dump/1" ||
    document.format === "forge-cloud-dump-page/1";
  const paged =
    document.format === PAGE_FORMAT ||
    document.format === "forge-cloud-dump-page/1";
  if (
    Object.keys(document).sort().join() !==
    (paged ? "format,last,next,page,tables" : "format,tables")
  )
    throw invalid(
      paged
        ? "A dump page must have exactly format, page, last, next and tables"
        : "The dump must have exactly format and tables",
    );
  if (!paged && document.format !== DUMP_FORMAT && !old)
    throw invalid(`The dump format must be ${DUMP_FORMAT}`);
  if (
    paged &&
    (!Number.isSafeInteger(document.page) ||
      (document.page as number) < 0 ||
      document.last !== (document.next === null) ||
      (document.next !== null &&
        (typeof document.next !== "string" ||
          document.next.length > MAX_CURSOR_LENGTH)))
  )
    throw invalid(
      "A dump page needs a page number and next (null on the last)",
    );
  const given = document.tables as Record<string, unknown> | null;
  if (given === null || typeof given !== "object" || Array.isArray(given))
    throw invalid("The dump needs a tables object");
  const names = Object.keys(TABLES).filter(
    (table) => !old || table !== COMMAND_RECEIPTS,
  );
  if (Object.keys(given).sort().join() !== [...names].sort().join())
    throw invalid(`The dump tables must be exactly ${names.join(", ")}`);
  const tables: Record<string, Row[]> = {};
  for (const [table, { columns }] of Object.entries(TABLES)) {
    if (old && table === COMMAND_RECEIPTS) {
      tables[table] = [];
      continue;
    }
    const rows = given[table];
    if (!Array.isArray(rows)) throw invalid(`${table} must be an array`);
    if (!paged && rows.length > MAX_ROWS_PER_TABLE)
      throw invalid(`${table} has more than ${MAX_ROWS_PER_TABLE} rows`);
    tables[table] = (rows as Record<string, unknown>[]).map((row) => {
      if (
        table === "domain_cloud_requests" &&
        isObject(row) &&
        !("created_at" in row)
      )
        row = { ...row, created_at: 0 };
      if (
        row === null ||
        typeof row !== "object" ||
        Object.keys(row).sort().join() !== [...columns].sort().join()
      )
        throw invalid(`A ${table} row must have exactly ${columns.join(", ")}`);
      return Object.fromEntries(
        columns.map((column) => {
          const value = row[column];
          if (
            table === "domain_cloud_requests" &&
            column === "created_at" &&
            !validRequestAge(value, restoreNow)
          )
            throw invalid(
              "domain_cloud_requests.created_at must be a nonnegative safe integer at most 60 seconds ahead of restore time",
            );
          if (
            (typeof value === "string" &&
              value.length <= valueLimit(table, column)) ||
            (typeof value === "number" && Number.isSafeInteger(value))
          )
            return [column, value];
          throw invalid(
            `${table}.${column} must be a string (up to ${valueLimit(table, column)} characters) or a safe integer (53 bits)`,
          );
        }),
      );
    });
  }
  return paged
    ? {
        format: document.format as string,
        page: document.page as number,
        last: document.last as boolean,
        next: document.next as string | null,
        tables,
      }
    : { format: DUMP_FORMAT, tables };
}

const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const INTERNAL_NAMESPACE_PREFIX = "~";
const rejectedRow = (table: string, key: string): ForgeFailure =>
  new ForgeFailure({
    code: "RESTORE_INVALID_ROW",
    message: `${table} row ${key} is not valid state`,
    retry: "never",
  });

function checkServerReceipt(row: Row, now: number): void {
  const key = String(row.request_id);
  const bad = (): never => {
    throw rejectedRow("domain_cloud_requests", key);
  };
  let fingerprint: unknown;
  let result: unknown;
  try {
    fingerprint = parseRestoreJson(String(row.fingerprint));
    result = parseRestoreJson(String(row.result));
  } catch {
    return bad();
  }
  const input = fingerprint as {
    route?: unknown;
    subject?: unknown;
    retryUntil?: unknown;
  } | null;
  if (
    !REQUEST_ID.test(key) ||
    input === null ||
    typeof input !== "object" ||
    !["claim", "renew", "release"].includes(String(input.route)) ||
    typeof input.subject !== "string" ||
    !validRequestAge(row.created_at, now) ||
    (input.retryUntil !== undefined &&
      (!Number.isSafeInteger(input.retryUntil) ||
        Number(input.retryUntil) <= Number(row.created_at))) ||
    ("scope" in input && !versioned(input))
  )
    bad();
  if (row.outcome === "ok") {
    const lease = validateLeaseRecord(result);
    if (!lease.ok || lease.value.subject !== input!.subject) bad();
  } else {
    const failure = validateForgeError(result);
    if (
      !failure.ok ||
      (!String(row.outcome).startsWith("LEASE_") &&
        row.outcome !== "INPUT_INVALID") ||
      failure.value.code !== row.outcome
    )
      bad();
  }
}

const RESTORE_PARSED_JSON_COLUMNS: Record<string, string[]> = {
  state_records: ["body"],
  state_events: ["body"],
  state_leases: ["body"],
  state_requests: ["fingerprint", "result"],
  domain_cloud_requests: ["fingerprint", "result"],
  [COMMAND_RECEIPTS]: ["fingerprint", "result"],
};

function refuseOverBudgetJsonBeforeParsing(
  tables: Record<string, Row[]>,
): void {
  for (const [table, columns] of Object.entries(RESTORE_PARSED_JSON_COLUMNS))
    for (const row of tables[table] ?? [])
      for (const column of columns)
        if (
          (typeof row.namespace === "string" &&
            row.namespace.startsWith(INTERNAL_NAMESPACE_PREFIX)) ||
          !withinRestoreBudget(String(row[column]))
        )
          throw rejectedRow(
            table,
            table === "domain_cloud_requests" || table === COMMAND_RECEIPTS
              ? String(row.request_id)
              : JSON.stringify([
                  row.namespace,
                  row.key ?? row.subject ?? row.request_id,
                ]),
          );
}

function insertRows(db: SqlDatabase, tables: Record<string, Row[]>): void {
  const restoreNow = Date.now();
  for (const row of tables.domain_cloud_requests!)
    if (!validRequestAge(row.created_at, restoreNow))
      throw rejectedRow("domain_cloud_requests", String(row.request_id));
  for (const [table, { columns }] of Object.entries(TABLES))
    for (const row of tables[table]!)
      try {
        db.run(
          `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
          columns.map((column) => row[column]!),
        );
        // The installed age trigger stamps zero. Restore the admitted audit value exactly.
        if (table === "domain_cloud_requests" && row.created_at === 0)
          db.run(`UPDATE ${table} SET created_at=0 WHERE request_id=?`, [
            row.request_id!,
          ]);
      } catch (error) {
        const refusal = storageFailure(error);
        if (refusal) throw refusal;
        throw invalid(`A ${table} row conflicts with another row`);
      }
}

function admitFamilies(owner: StateOwner, rows: readonly Row[]): void {
  for (const row of rows) {
    const issue =
      row.namespace === "forge/work" &&
      /^issue:work-[0-9]+$/.test(String(row.key));
    const families = owner.hasRecordFamilies(String(row.namespace));
    if (!issue && !families) continue;
    const refused = () =>
      rejectedRow("state_records", JSON.stringify([row.namespace, row.key]));
    let record: StateRecord;
    try {
      record = parseRestoreJson(String(row.body)) as StateRecord;
      if (
        !validateStateRecord(record).ok ||
        record.namespace !== row.namespace ||
        record.key !== row.key
      )
        throw new Error();
    } catch {
      if (!families) continue;
      throw refused();
    }
    const value = record.value;
    if (
      issue &&
      (!isObject(value) ||
        ["attempts", "selection", "participants"].some((name) =>
          Object.hasOwn(value, name),
        ))
    )
      throw refused();
    if (families) owner.assertRecordFamily(record);
  }
}

const commentOrLinkFamilyOf = (key: string) =>
  /^((?:comment|link):[^:]+:)[1-9][0-9]*$/.exec(key)?.[1];
const WORK_ISSUE_NUMBERING = {
  namespace: "forge/work",
  prefix: "issue:work-",
  family: commentOrLinkFamilyOf,
};
const SEEDER = { kind: "agent", id: "cloud-restore" } as const;

function admitStagedNamespaces(db: SqlDatabase): void {
  for (const [table, key] of [
    ["state_records", "key"],
    ["state_events", "key"],
    ["state_leases", "subject"],
    ["state_requests", "request_id"],
  ] as const) {
    const row = db.get(
      `SELECT namespace,${key} AS key FROM ${table} WHERE namespace GLOB ? LIMIT 1`,
      [`${INTERNAL_NAMESPACE_PREFIX}*`],
    );
    if (row) throw rejectedRow(table, JSON.stringify([row.namespace, row.key]));
  }
}

function verifyRestored(db: SqlDatabase): {
  found: NumberedSummary;
  events: number;
} {
  const receipts = Object.keys(TABLES).indexOf("domain_cloud_requests");
  const restoreNow = Date.now();
  for (const { table, row } of streamRowsInDumpOrder(db, receipts, null))
    if (table === receipts) checkServerReceipt(row, restoreNow);
    else checkCommandReceipt(row);
  const events = Number(db.get("SELECT COUNT(*) AS n FROM state_events")!.n);
  try {
    const found = verifyEventDerivedState(
      db,
      events,
      undefined,
      WORK_ISSUE_NUMBERING,
    );
    return { found: found!, events };
  } catch (error) {
    if (error instanceof RestoreConsistencyFailure)
      throw rejectedRow(error.table, error.key);
    throw error;
  }
}

function settleFloor(
  db: SqlDatabase,
  owner: StateOwner,
  limits: Limits,
  restored: { found: NumberedSummary; events: number },
  finalize?: () => void,
): void {
  try {
    let events = restored.events;
    for (const [prefix, found] of [
      [WORK_ISSUE_NUMBERING.prefix, restored.found] as const,
      ...(restored.found.groups ?? []),
    ])
      if (
        owner.seedNumberFloor(
          WORK_ISSUE_NUMBERING.namespace,
          prefix,
          found,
          SEEDER,
          events,
        )
      )
        events++;
  } catch (error) {
    if (error instanceof RestoreConsistencyFailure)
      throw rejectedRow(error.table, error.key);
    throw error;
  }
  owner.releaseRestoredLeases();
  finalize?.();
  assertRetentionAuthority(db);
  assertLimitsBeforeLoadingRows(
    db,
    limits,
    "RESTORE_TOO_LARGE",
    "The restored project",
  );
  db.run(`UPDATE ${COMMAND_RECEIPTS} SET imported=1`);
  freshEpoch(db);
}

export function assertRestoreCompatible(storage: DurableStorage): void {
  const tables = Object.keys(checkpointTables);
  const statements = [
    "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
    ...tables.map((table) => `SELECT 1 FROM ${table} LIMIT 1`),
  ];
  for (const table of tables) {
    const db = readOnlyStore(storage, table, statements);
    if (db !== undefined) {
      assertNoCheckpoint(db);
      return;
    }
  }
}

export function restoreDump(
  db: SqlDatabase,
  owner: StateOwner,
  dump: Dump,
  limits: Limits,
  finalize?: () => void,
): Record<string, number> {
  return db.transaction(() => {
    const before = dumpOf(db);
    if (Object.values(before.tables).some((rows) => rows.length > 0))
      throw new ForgeFailure({
        code: "RESTORE_TARGET_NOT_EMPTY",
        message: "A dump restores only into an empty project",
        retry: "never",
      });
    insertRows(db, dump.tables);
    assertLimitsBeforeLoadingRows(
      db,
      limits,
      "RESTORE_TOO_LARGE",
      "The restored project",
    );
    refuseOverBudgetJsonBeforeParsing(dump.tables);
    admitFamilies(owner, dump.tables.state_records!);
    const restored = verifyRestored(db);
    if (JSON.stringify(dumpOf(db)) !== JSON.stringify(dump))
      throw invalid(
        "The dump rows must be in dump order and read back identical",
      );
    settleFloor(db, owner, limits, restored, finalize);
    return counts(dump.tables);
  });
}

/** Removes every staged row. Only an unprovisioned project has staged rows, and it serves nothing. */
export function clearStaged(db: SqlDatabase): void {
  db.transaction(() => {
    for (const table of Object.keys(TABLES)) db.run(`DELETE FROM ${table}`);
    if (
      db.get(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='state_retention'",
      )
    ) {
      db.run("UPDATE state_retention SET sequence=0 WHERE id=1");
      db.run("DELETE FROM state_namespace_watermarks");
      db.run("DELETE FROM state_allocation_keys");
    }
  });
}

export function restorePage(
  db: SqlDatabase,
  owner: StateOwner,
  page: Page,
  limits: Limits,
  finalize?: () => void,
): Record<string, number> {
  return db.transaction(() => {
    assertNoCheckpoint(db);
    if (page.page === 0) clearStaged(db);
    insertRows(db, page.tables);
    assertLimitsBeforeLoadingRows(
      db,
      limits,
      "RESTORE_TOO_LARGE",
      "The staged restore",
    );
    refuseOverBudgetJsonBeforeParsing(page.tables);
    admitFamilies(owner, page.tables.state_records!);
    if (page.last) {
      admitStagedNamespaces(db);
      settleFloor(db, owner, limits, verifyRestored(db), finalize);
    }
    return counts(page.tables);
  });
}

function freshEpoch(db: SqlDatabase): void {
  db.run(
    `UPDATE ${EXPORT_STATE} SET epoch=lower(hex(randomblob(16))), revision=0 WHERE id=1`,
  );
}

function checkCommandReceipt(row: Row): void {
  const bad = (): never => {
    throw rejectedRow(COMMAND_RECEIPTS, String(row.request_id));
  };
  let fingerprint: unknown, result: unknown;
  try {
    fingerprint = parseRestoreJson(String(row.fingerprint));
    result = parseRestoreJson(String(row.result));
  } catch {
    return bad();
  }
  if (row.request_id === DENIAL_BARRIER_ID) {
    if (
      row.fingerprint !== "{}" ||
      row.outcome !== "refused" ||
      !isObject(result) ||
      result.code !== "UNAVAILABLE" ||
      !validateForgeError(result).ok ||
      typeof row.created_at !== "number" ||
      typeof row.expires_at !== "number" ||
      row.created_at < 0 ||
      row.expires_at <= row.created_at
    )
      bad();
    return;
  }
  if (
    !/^[cs]2:[a-f0-9]{64}$/.test(String(row.request_id)) ||
    !isObject(fingerprint) ||
    !versioned(fingerprint) ||
    typeof fingerprint.input !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(fingerprint.input) ||
    typeof row.created_at !== "number" ||
    typeof row.expires_at !== "number" ||
    row.created_at < 0 ||
    row.expires_at <= row.created_at ||
    !["ok", "refused"].includes(String(row.outcome)) ||
    (row.outcome === "refused" && !validateForgeError(result).ok)
  )
    bad();
}

export function admitStateWrite(
  records: readonly StateRecord[],
  events: readonly StateEvent[],
  receipt: Row,
): void {
  for (const [table, values, validate] of [
    ["state_records", records, validateStateRecord],
    ["state_events", events, validateStateEvent],
  ] as const)
    for (const value of values)
      if (!withinRestoreBudget(canonicalJson(value)) || !validate(value).ok)
        throw rejectedRow(table, value.key);
  refuseOverBudgetJsonBeforeParsing({ [COMMAND_RECEIPTS]: [receipt] });
  checkCommandReceipt(receipt);
}
