import { createHash } from "node:crypto";
import { ForgeFailure } from "../../contract/failure.ts";
import {
  validateLeaseRecord,
  validateStateNamespace,
  validateStateRecord,
} from "../../generated/validators.ts";
import type { SqlDatabase, SqlRow, SqlValue } from "../../ports/store.ts";
import type { StateRecord } from "../../generated/types.ts";
import { parseRestoreJson } from "./restore-json.ts";
import { allocationFloorNumber } from "./allocation-floor.ts";

/** Owner metadata, deliberately separate from the cloud v2 wire tables. */
export const checkpointTables = {
  state_checkpoint_header:
    "id INTEGER PRIMARY KEY CHECK(id=1), format_version INTEGER NOT NULL, lineage TEXT NOT NULL, generation INTEGER NOT NULL CHECK(generation>0), covered_sequence INTEGER NOT NULL CHECK(covered_sequence>=0), retention_policy_version INTEGER NOT NULL CHECK(retention_policy_version>0), archive_through INTEGER NOT NULL CHECK(archive_through>=0 AND archive_through<=covered_sequence)",
  state_checkpoint_live:
    "namespace TEXT NOT NULL, key TEXT NOT NULL, sequence INTEGER NOT NULL CHECK(sequence>0), revision INTEGER NOT NULL CHECK(revision>0), digest TEXT NOT NULL, PRIMARY KEY(namespace,key)",
  state_checkpoint_deleted:
    "namespace TEXT NOT NULL, key TEXT NOT NULL, sequence INTEGER NOT NULL CHECK(sequence>0), revision INTEGER NOT NULL CHECK(revision>0), PRIMARY KEY(namespace,key)",
  state_checkpoint_leases:
    "namespace TEXT NOT NULL, subject TEXT NOT NULL, sequence INTEGER NOT NULL CHECK(sequence>0), generation INTEGER NOT NULL CHECK(generation>0), body TEXT NOT NULL, PRIMARY KEY(namespace,subject)",
  state_checkpoint_reservations:
    "namespace TEXT NOT NULL, prefix TEXT NOT NULL, sequence INTEGER NOT NULL CHECK(sequence>0), number INTEGER NOT NULL CHECK(number>0), PRIMARY KEY(namespace,prefix,number)",
  state_checkpoint_floors:
    "namespace TEXT NOT NULL, prefix TEXT NOT NULL, sequence INTEGER NOT NULL CHECK(sequence>0), highest INTEGER NOT NULL CHECK(highest>=0), PRIMARY KEY(namespace,prefix)",
  state_checkpoint_receipts:
    "namespace TEXT NOT NULL, request_id TEXT NOT NULL, sequence INTEGER NOT NULL CHECK(sequence>0), fingerprint_digest TEXT NOT NULL, result_digest TEXT NOT NULL, PRIMARY KEY(namespace,request_id)",
  state_checkpoint_denied:
    "namespace TEXT NOT NULL, request_id TEXT NOT NULL, sequence INTEGER NOT NULL CHECK(sequence>0), PRIMARY KEY(namespace,request_id)",
} as const;

/** Tuples use table column order, excluding the singleton header's SQL id. */
export interface Checkpoint {
  readonly header: readonly [
    formatVersion: 2,
    lineage: string,
    generation: number,
    coveredSequence: number,
    retentionPolicyVersion: number,
    archiveThrough: number,
  ];
  readonly live: readonly (readonly [
    namespace: string,
    key: string,
    sequence: number,
    revision: number,
    digest: string,
  ])[];
  readonly deleted: readonly (readonly [
    namespace: string,
    key: string,
    sequence: number,
    revision: number,
  ])[];
  readonly leases: readonly (readonly [
    namespace: string,
    subject: string,
    sequence: number,
    generation: number,
    body: string,
  ])[];
  readonly reservations: readonly (readonly [
    namespace: string,
    prefix: string,
    sequence: number,
    number: number,
  ])[];
  readonly floors: readonly (readonly [
    namespace: string,
    prefix: string,
    sequence: number,
    highest: number,
  ])[];
  readonly receipts: readonly (readonly [
    namespace: string,
    requestId: string,
    sequence: number,
    fingerprintDigest: string,
    resultDigest: string,
  ])[];
  readonly denied: readonly (readonly [
    namespace: string,
    requestId: string,
    sequence: number,
  ])[];
}

// s: nonempty text; e: prefix text; p: positive; z: nonnegative; d: SHA-256; b: lease body.
const shapes = {
  header: "pspzpz",
  live: "ssppd",
  deleted: "sspp",
  leases: "ssppb",
  reservations: "sepp",
  floors: "sepz",
  receipts: "sspdd",
  denied: "ssp",
} as const;
function invalid(message = "Invalid checkpoint"): never {
  throw new ForgeFailure({ code: "INPUT_INVALID", message, retry: "never" });
}
export function checkpointFormat(version: unknown): number | undefined {
  if (version === undefined) return;
  if (Number(version) !== 2) invalid("CHECKPOINT_FORMAT_UNSUPPORTED");
  return 2;
}
function canonical(value: unknown): string {
  const walk = (v: unknown): unknown => {
    if (typeof v === "number" && !Number.isFinite(v))
      invalid("Invalid checkpoint number");
    return Array.isArray(v)
      ? v.map(walk)
      : v !== null && typeof v === "object"
        ? Object.fromEntries(
            Object.entries(v)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([k, entry]) => [k, walk(entry)]),
          )
        : v;
  };
  return JSON.stringify(walk(value));
}
function rowValid(
  value: unknown,
  shape: string,
): asserts value is (string | number)[] {
  if (!Array.isArray(value) || value.length !== shape.length) invalid();
  for (let i = 0; i < shape.length; i++) {
    const cell: unknown = value[i],
      rule = shape[i];
    if (rule === "p" || rule === "z") {
      if (
        typeof cell !== "number" ||
        !Number.isSafeInteger(cell) ||
        cell < (rule === "p" ? 1 : 0)
      )
        invalid();
    } else if (
      typeof cell !== "string" ||
      (rule !== "e" && !cell.length) ||
      !cell.isWellFormed() ||
      (rule === "d" && !/^sha256:[0-9a-f]{64}$/.test(cell))
    )
      invalid();
  }
}
/** Strict on fields, tuple widths, primary-key order and the coverage boundary. */
export function decodeCheckpoint(text: string): Checkpoint {
  let parsed: unknown;
  try {
    parsed = parseRestoreJson(text);
  } catch {
    return invalid();
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    invalid();
  const value = parsed as Record<string, unknown>;
  if (Object.keys(value).sort().join() !== Object.keys(shapes).sort().join())
    invalid();
  if (Array.isArray(value.header) && checkpointFormat(value.header[0]) !== 2)
    invalid("Checkpoint format unsupported; newer Forge required");
  rowValid(value.header, shapes.header);
  const covered = value.header[3] as number;
  if ((value.header[5] as number) > covered) invalid();
  const live = new Set<string>();
  for (const [kind, shape] of Object.entries(shapes)) {
    if (kind === "header") continue;
    const rows = value[kind];
    if (!Array.isArray(rows)) invalid();
    let previous: (string | number)[] | undefined;
    for (const row of rows as unknown[]) {
      rowValid(row, shape);
      if (
        !validateStateNamespace(row[0]).ok ||
        (row[1] as string).length > 500 ||
        (row[2] as number) > covered
      )
        invalid();
      const key = [
        row[0]!,
        row[1]!,
        ...(kind === "reservations" ? [row[3]!] : []),
      ];
      if (previous) {
        const differing = key.findIndex(
          (cell, index) => cell !== previous![index],
        );
        const left = key[differing]!,
          right = previous[differing]!;
        // SQLite BINARY text order is UTF-8, not JavaScript's UTF-16 order.
        if (
          differing < 0 ||
          (typeof left === "string" && typeof right === "string"
            ? Buffer.compare(Buffer.from(left), Buffer.from(right)) < 0
            : left < right)
        )
          invalid();
      }
      previous = key;
      const identity = JSON.stringify(key);
      if (kind === "live") live.add(identity);
      if (kind === "deleted" && live.has(identity)) invalid();
      if (kind === "leases") {
        let lease: unknown;
        try {
          lease = parseRestoreJson(row[4] as string);
        } catch {
          return invalid();
        }
        if (!validateLeaseRecord(lease).ok) invalid();
        const body = lease as { subject: string; generation: number };
        if (
          body.subject !== row[1] ||
          body.generation !== row[3] ||
          canonical(lease) !== row[4]
        )
          invalid();
      }
    }
  }
  return value as unknown as Checkpoint;
}
export function encodeCheckpoint(value: Checkpoint): string {
  const checked = decodeCheckpoint(JSON.stringify(value));
  return canonical(checked);
}
export function checkpointDigest(value: Checkpoint): string {
  return `sha256:${createHash("sha256").update(encodeCheckpoint(value)).digest("hex")}`;
}
export function recordDigest(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonical(value)).digest("hex")}`;
}

export function checkpointCommitment(db: SqlDatabase, pageSize = 256): string {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1)
    invalid("Invalid checkpoint page size");
  const hash = createHash("sha256");
  for (const table of Object.keys(checkpointTables)) {
    const keys = db
      .all(`PRAGMA table_info(${table})`)
      .filter((column) => Number(column.pk) > 0)
      .sort((a, b) => Number(a.pk) - Number(b.pk))
      .map((column) => String(column.name));
    let after: SqlValue[] = [];
    hash.update(table);
    for (;;) {
      const rows = db.all(
        `SELECT * FROM ${table}${after.length ? ` WHERE (${keys.join(",")}) > (${keys.map(() => "?").join(",")})` : ""} ORDER BY ${keys.join(",")} LIMIT ?`,
        [...after, pageSize],
      );
      for (const row of rows)
        hash.update(
          canonical(
            Object.fromEntries(
              Object.entries(row)
                .filter(([column]) => column !== "commitment")
                .map(([column, value]) => [
                  column,
                  typeof value === "bigint" ? Number(value) : value,
                ]),
            ),
          ),
        );
      if (rows.length < pageSize) break;
      after = keys.map((column) => rows.at(-1)![column]!);
    }
  }
  if (
    db.get(
      "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='state_retired'",
    )
  ) {
    let after = "";
    for (;;) {
      const retired = db.all(
        "SELECT namespace,through_sequence,at FROM state_retired WHERE namespace>? ORDER BY namespace LIMIT ?",
        [after, pageSize],
      );
      for (const row of retired) {
        hash.update("state_retired");
        hash.update(
          canonical([row.namespace, Number(row.through_sequence), row.at]),
        );
      }
      if (retired.length < pageSize) break;
      after = String(retired.at(-1)!.namespace);
    }
  }
  return `sha256:${hash.digest("hex")}`;
}

export interface CheckpointSeed {
  readonly coveredSequence: number;
  readonly archiveThrough: number;
  readonly live: Checkpoint["live"];
  readonly deleted: Checkpoint["deleted"];
  readonly floors: Checkpoint["floors"];
  readonly receipts: Checkpoint["receipts"];
  readonly leases: Checkpoint["leases"];
}

/** Inspect once alongside the first receipt page, adding no empty-store probes. */
export function readReplayStart(
  db: SqlDatabase,
  pageSize: number,
  checkpointCapable: boolean,
): {
  readonly checkpoint: CheckpointSeed | undefined;
  readonly receipts: readonly SqlRow[];
  readonly hasRequestAge: boolean;
} {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1)
    invalid("Invalid checkpoint page size");
  const receiptPage =
    "SELECT namespace,request_id,fingerprint,result FROM state_requests ORDER BY namespace,request_id LIMIT ?";
  if (!checkpointCapable)
    return {
      checkpoint: undefined,
      receipts: db.all(receiptPage, [pageSize]),
      hasRequestAge: false,
    };
  const readFirst = (columns: string) =>
    db.all(
      `SELECT receipts.*,header.*,(${Object.keys(checkpointTables)
        .map((table) => `EXISTS(SELECT 1 FROM ${table})`)
        .join(
          " OR ",
        )}) AS checkpoint_entries FROM (SELECT 1) LEFT JOIN (SELECT ${columns},1 AS checkpoint_request FROM state_requests ORDER BY namespace,request_id LIMIT ?) AS receipts ON 1 LEFT JOIN state_checkpoint_header AS header ON header.id=1 ORDER BY namespace,request_id LIMIT ?`,
      [pageSize, pageSize],
    );
  let hasRequestAge = true;
  let firstPage: readonly SqlRow[];
  try {
    firstPage = readFirst("namespace,request_id,fingerprint,result,created_at");
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !/no such column:\s*created_at/i.test(error.message)
    )
      throw error;
    hasRequestAge = false;
    firstPage = readFirst("namespace,request_id,fingerprint,result");
  }
  const first = firstPage[0];
  if (!first) invalid("Invalid checkpoint inspection");
  const receipts = first.checkpoint_request === null ? [] : firstPage;
  const header = first.id === null ? undefined : first;
  if (!header) {
    if (Number(first.checkpoint_entries) !== 0)
      invalid("Checkpoint entries require a header");
    return { checkpoint: undefined, receipts, hasRequestAge };
  }
  checkpointFormat(header.format_version);
  if (header.commitment && Number(header.archive_through) === 0)
    invalid("Checkpoint commitment requires repair");
  if (
    Number(header.archive_through) > 0 &&
    header.commitment !== checkpointCommitment(db, pageSize)
  )
    invalid("Checkpoint commitment requires repair");
  for (const kind of ["denied"])
    if (db.get(`SELECT 1 FROM state_checkpoint_${kind} LIMIT 1`))
      invalid(`Unsupported checkpoint ${kind} entries; newer Forge required`);
  const liveFloors: Checkpoint["floors"][number][] = [];
  const read = (
    kind: string,
    columns: readonly string[],
    keys: readonly string[],
  ): SqlValue[][] => {
    const result: SqlValue[][] = [];
    let after: readonly SqlValue[] | undefined;
    const extra = kind === "live" ? ",body" : "";
    for (;;) {
      const rows = db.all(
        `SELECT ${columns.join(",")}${extra} FROM state_checkpoint_${kind}${after === undefined ? "" : ` WHERE (${keys.join(",")}) > (${keys.map(() => "?").join(",")})`} ORDER BY ${keys.join(",")} LIMIT ?`,
        [...(after ?? []), pageSize],
      );
      for (const row of rows) {
        if (kind === "live") {
          const record = parseRestoreJson(String(row.body)) as StateRecord;
          if (
            !validateStateRecord(record).ok ||
            record.namespace !== row.namespace ||
            record.key !== row.key ||
            record.revision !== Number(row.revision) ||
            recordDigest(record) !== row.digest
          )
            invalid("Invalid checkpoint live body");
          if (record.key.startsWith("allocation:")) {
            const prefix = record.key.slice("allocation:".length);
            const number = allocationFloorNumber(record.value, prefix);
            if (number !== undefined)
              liveFloors.push([
                record.namespace,
                prefix,
                Number(row.sequence),
                number,
              ]);
          }
        }
        result.push(
          columns.map((column) => {
            const cell = row[column]!;
            return typeof cell === "bigint" ? Number(cell) : cell;
          }),
        );
      }
      if (rows.length < pageSize) return result;
      after = keys.map((column) => rows.at(-1)![column]!);
    }
  };
  const checkpoint = {
    header: [
      "format_version",
      "lineage",
      "generation",
      "covered_sequence",
      "retention_policy_version",
      "archive_through",
    ].map((column) => {
      const cell = header[column];
      return typeof cell === "bigint" ? Number(cell) : cell;
    }),
    live: read(
      "live",
      ["namespace", "key", "sequence", "revision", "digest"],
      ["namespace", "key"],
    ),
    deleted: read(
      "deleted",
      ["namespace", "key", "sequence", "revision"],
      ["namespace", "key"],
    ),
    receipts: read(
      "receipts",
      [
        "namespace",
        "request_id",
        "sequence",
        "fingerprint_digest",
        "result_digest",
      ],
      ["namespace", "request_id"],
    ),
    leases: read(
      "leases",
      ["namespace", "subject", "sequence", "generation", "body"],
      ["namespace", "subject"],
    ),
    floors: read(
      "floors",
      ["namespace", "prefix", "sequence", "highest"],
      ["namespace", "prefix"],
    ),
    reservations: read(
      "reservations",
      ["namespace", "prefix", "sequence", "number"],
      ["namespace", "prefix", "number"],
    ),
    denied: [],
  } as unknown as Checkpoint;
  const empty = {
    ...checkpoint,
    live: [],
    deleted: [],
    receipts: [],
    floors: [],
    reservations: [],
    leases: [],
  };
  decodeCheckpoint(JSON.stringify(empty));
  for (const kind of [
    "live",
    "deleted",
    "receipts",
    "floors",
    "reservations",
    "leases",
  ] as const)
    for (const row of checkpoint[kind])
      decodeCheckpoint(JSON.stringify({ ...empty, [kind]: [row] }));
  if (
    db.get(
      "SELECT 1 FROM state_checkpoint_live l JOIN state_checkpoint_deleted d USING(namespace,key) LIMIT 1",
    )
  )
    invalid();
  if (
    db.get(
      "SELECT 1 FROM (SELECT namespace,key,sequence FROM state_checkpoint_live UNION ALL SELECT namespace,key,sequence FROM state_checkpoint_deleted) c LEFT JOIN state_namespace_watermarks w USING(namespace) WHERE w.sequence IS NULL OR w.sequence<c.sequence OR NOT EXISTS (SELECT 1 FROM state_allocation_keys a WHERE a.namespace=c.namespace AND a.key=c.key) LIMIT 1",
    )
  )
    invalid("Checkpoint retention authority requires repair");
  if (
    db.get(
      "SELECT 1 FROM state_checkpoint_leases c LEFT JOIN state_namespace_watermarks w USING(namespace) WHERE w.sequence IS NULL OR w.sequence<c.sequence LIMIT 1",
    )
  )
    invalid("Checkpoint namespace watermark requires repair");
  if (
    db.get(
      "SELECT 1 FROM state_namespace_watermarks w WHERE w.sequence<>MAX(COALESCE((SELECT MAX(sequence) FROM state_checkpoint_live WHERE namespace=w.namespace),0),COALESCE((SELECT MAX(sequence) FROM state_checkpoint_deleted WHERE namespace=w.namespace),0),COALESCE((SELECT MAX(sequence) FROM state_checkpoint_leases WHERE namespace=w.namespace),0),COALESCE((SELECT MAX(sequence) FROM state_events WHERE namespace=w.namespace AND sequence>?),0)) LIMIT 1",
      [checkpoint.header[3]],
    )
  )
    invalid("Checkpoint namespace watermark requires repair");
  if (
    db.get(
      "SELECT 1 FROM state_allocation_keys a WHERE NOT EXISTS (SELECT 1 FROM state_checkpoint_live c WHERE c.namespace=a.namespace AND c.key=a.key) AND NOT EXISTS (SELECT 1 FROM state_checkpoint_deleted c WHERE c.namespace=a.namespace AND c.key=a.key) AND NOT EXISTS (SELECT 1 FROM state_events e WHERE e.namespace=a.namespace AND e.key=a.key AND e.sequence>? AND json_extract(e.body,'$.type') IN (e.namespace||':record.updated@1',e.namespace||':record.deleted@1')) LIMIT 1",
      [checkpoint.header[3]],
    )
  )
    invalid("Checkpoint deletion floor coverage requires repair");
  if (
    Number(header.retention_policy_version) !==
      Number(
        db.get("SELECT policy_version FROM state_retention WHERE id=1")
          ?.policy_version,
      ) ||
    db.get(
      "SELECT 1 FROM state_checkpoint_reservations c WHERE NOT EXISTS (SELECT 1 FROM state_allocation_keys a WHERE a.namespace=c.namespace AND a.key=c.prefix||c.number) LIMIT 1",
    ) ||
    db.get(
      "SELECT 1 FROM state_checkpoint_floors c WHERE NOT EXISTS (SELECT 1 FROM state_allocation_keys a WHERE a.namespace=c.namespace AND a.key='allocation:'||c.prefix) LIMIT 1",
    )
  )
    invalid("Checkpoint allocator authority requires repair");
  return {
    checkpoint: {
      coveredSequence: checkpoint.header[3],
      archiveThrough: checkpoint.header[5],
      live: checkpoint.live,
      deleted: checkpoint.deleted,
      floors: [...checkpoint.floors, ...liveFloors],
      receipts: checkpoint.receipts,
      leases: checkpoint.leases,
    },
    receipts,
    hasRequestAge,
  };
}

/** Trusted owner-side inspection; older images may predate these tables. */
export function assertNoCheckpoint(db: SqlDatabase): void {
  for (const table of Object.keys(checkpointTables))
    if (
      db.get("SELECT name FROM sqlite_master WHERE type='table' AND name=?", [
        table,
      ]) &&
      db.get(`SELECT 1 FROM ${table} LIMIT 1`)
    )
      invalid("Checkpoint data requires a newer Forge");
}
