import { isProjectName } from "../cloud/src/project-name.ts";
import { ForgeFailure } from "../src/contract/failure.ts";
import tracker from "../schemas/tracker.json" with { type: "json" };
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createSqliteStore } from "../src/adapters/store-sqlite/index.ts";
import { type PrivateFileGuard } from "../src/adapters/store-sqlite/private-files.ts";
import { canonicalJson, isObject } from "../src/core/config/pointer.ts";
import {
  validateDeclaredWorkRecord,
  workFamilyDeclarations,
} from "../src/blocks/work/state-families.ts";
import {
  assertNoCheckpoint,
  checkpointTables,
} from "../src/core/state/checkpoint.ts";
import {
  StateOwner,
  verifyEventDerivedState,
  type NumberedSummary,
} from "../src/core/state/index.ts";
import { parseRestoreJson } from "../src/core/state/restore-json.ts";
import { stateMigrations } from "../src/core/state/migrations.ts";
import type { StateRecord, StateEvent } from "../src/generated/types.ts";
import type { SqlDatabase } from "../src/ports/store.ts";
import type { OwnedHandle } from "../src/ports/lifetime.ts";
import * as image from "../cloud/conformance/digest.ts";
import { domain } from "../cloud/src/project.ts";
import { durableStore } from "../cloud/src/store.ts";
import {
  dumpPage,
  dumpUsage,
  parseDump,
  type Limits,
  type Page,
} from "../cloud/src/dump.ts";

export interface SourceManifest {
  readonly project?: string;
  readonly sha256: string;
  readonly eventHighWaterMark: number;
  readonly records: number;
  readonly at: string;
}
const namespace = "forge/work";
const actor = { kind: "agent", id: "current-state-import" } as const;
const family = (key: string) =>
  /^((?:comment|link):[^:]+:)[1-9][0-9]*$/.exec(key)?.[1];
const numbered = { namespace, prefix: "issue:work-", family };
function invalid(
  observed?: { id: string; reason: string },
  message = "Unsupported or inconsistent current-state source",
): never {
  throw new ForgeFailure({
    code: "INPUT_INVALID",
    message,
    retry: "never",
    ...(observed === undefined ? {} : { observed }),
  });
}

const invalidInput = (): never => {
  throw new ForgeFailure({
    code: "INPUT_INVALID",
    message: "Invalid offline import input or readback",
    retry: "never",
  });
};
export async function digest(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(path))
    hash.update(chunk as Uint8Array);
  return hash.digest("hex");
}
export function sourceManifest(path: string): SourceManifest {
  try {
    const value = JSON.parse(fs.readFileSync(path, "utf8")) as SourceManifest;
    if (
      !value ||
      Object.keys(value).sort().join() !==
        (isProjectName(value.project)
          ? "at,eventHighWaterMark,project,records,sha256"
          : "at,eventHighWaterMark,records,sha256")
    )
      invalidInput();
    return value;
  } catch {
    return invalidInput();
  }
}
export function isolatedBackup(path: string): void {
  const stat = fs.lstatSync(path),
    header = Buffer.alloc(20);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    ["-wal", "-shm", "-journal"].some((suffix) => fs.existsSync(path + suffix))
  )
    invalidInput();
  const fd = fs.openSync(path, "r");
  try {
    if (fs.readSync(fd, header) !== 20 || header[18] !== 1 || header[19] !== 1)
      invalidInput();
  } finally {
    fs.closeSync(fd);
  }
}
export async function opened(
  path: string,
  readOnly: boolean,
  handles: OwnedHandle<SqlDatabase>[],
  security?: PrivateFileGuard,
): Promise<SqlDatabase> {
  const store = createSqliteStore(process.cwd(), security ? { security } : {});
  const result = await store.open({ path, readOnly });
  if (!result.ok) throw new Error("Cannot open offline scratch or backup");
  handles.push(result.handle);
  const db = result.handle.value;
  let active = false;
  return {
    ...db,
    transaction: (body) => {
      if (active) return body();
      return db.transaction(() => {
        active = true;
        try {
          return body();
        } finally {
          active = false;
        }
      });
    },
  };
}
export function migrationPrefix(source: SqlDatabase) {
  try {
    const applied = source.all(
      "SELECT id FROM state_migrations ORDER BY rowid LIMIT ?",
      [stateMigrations.length + 1],
    );
    if (
      applied.length === 0 ||
      applied.some(({ id }, index) => id !== stateMigrations[index]?.id)
    )
      invalidInput();
    return stateMigrations.slice(0, applied.length);
  } catch {
    return invalidInput();
  }
}
export function migrateVerifiedCopy(
  writable: SqlDatabase,
  schema: SqlDatabase,
  clock: { now(): number },
): void {
  try {
    writable.transaction(() => {
      verifySourceSchema(writable, schema);
      new StateOwner(writable, clock).initialize();
    });
  } catch {
    invalidInput();
  }
}
export function imageDigests(db: SqlDatabase) {
  const t = image.tally();
  for (const table of image.TABLES) {
    for (let offset = 0; ; offset += 128) {
      const keys = image.KEYS[table].join(",");
      const rows = db.all(
        `SELECT ${image.COLUMNS[table].join(",")} FROM ${table} ORDER BY ${keys} LIMIT 128 OFFSET ?`,
        [offset],
      );
      for (const row of rows) {
        const normal = { ...row };
        for (const column of image.COLUMNS[table])
          if (typeof normal[column] === "bigint")
            normal[column] = Number(normal[column]);
        image.fold(t, table, normal);
      }
      if (rows.length < 128) break;
    }
  }
  return image.digests(t);
}
const localReason =
  "local runtime state; retained in the pre-cutover snapshot; never imported as live approvals";
export const importDispositions: Readonly<
  Record<string, { convert: boolean; reason: string }>
> = Object.fromEntries<{ convert: boolean; reason: string }>([
  ..."issue comment link landing reopen attempt evidence cleanup selection slots allocation"
    .split(" ")
    .map(
      (name) =>
        [name, { convert: true, reason: "persisted project data" }] as const,
    ),
  ..."autopilot autopilot-global autopilot-clock autopilot-ask autopilot-event autopilot-merge"
    .split(" ")
    .map((name) => [name, { convert: false, reason: localReason }] as const),
  ..."participant note bound-lane lane-evidence".split(" ").map(
    (name) =>
      [
        name,
        {
          convert: false,
          reason:
            "local lane authority and notes; retained in the pre-cutover snapshot",
        },
      ] as const,
  ),
]);
function disposition(key: string) {
  const names = Object.keys(workFamilyDeclarations).filter(
    (name) => workFamilyDeclarations[name]!.key.exec(key)?.[0] === key,
  );
  return names.length === 1 ? importDispositions[names[0]!] : undefined;
}
export const ordinaryKey = (ns: string, key: string): boolean =>
  ns === namespace && disposition(key)?.convert === true;
const legacyCloseReason =
  "Imported: closed before Forge required close evidence";
const selectionReasonCap =
  tracker.$defs.TrackerItem.properties.selection.properties.reason.maxLength;
const reopenReasonCap = tracker.$defs.CommentInput.properties.body.maxLength;
const codePoints = (value: string) => Array.from(value);
const overCap = (
  value: unknown,
  cap: number,
  unitCap = Number.POSITIVE_INFINITY,
): value is string =>
  typeof value === "string" &&
  (codePoints(value).length > cap || value.length > unitCap);
const truncateReason = (value: string, cap: number, unitCap: number) => {
  const kept: string[] = [];
  let units = 0;
  for (const point of codePoints(value)) {
    if (kept.length >= cap - 3 || units + point.length > unitCap - 3) break;
    kept.push(point);
    units += point.length;
  }
  return `${kept.join("")}...`;
};
function repairFields(
  value: Record<string, unknown>,
  fields: readonly string[],
  cap: number,
  unitCap = Number.POSITIVE_INFINITY,
) {
  let repaired: Record<string, unknown> | undefined;
  for (const field of fields) {
    const text = value[field];
    if (overCap(text, cap, unitCap)) {
      repaired ??= { ...value };
      repaired[field] = truncateReason(text, cap, unitCap);
    }
  }
  return repaired ?? value;
}
function repairCappedReasons(key: string, value: unknown) {
  if (!isObject(value)) return value;
  if (key.startsWith("selection:"))
    return repairFields(value, ["reason"], selectionReasonCap);
  if (key.startsWith("attempt:") && isObject(value.superseded)) {
    const superseded = repairFields(
      value.superseded,
      ["reason"],
      selectionReasonCap,
    );
    return superseded === value.superseded ? value : { ...value, superseded };
  }
  if (key.startsWith("reopen:"))
    return repairFields(value, ["reason"], reopenReasonCap, reopenReasonCap);
  return value;
}
export function admitSource(key: string, value: unknown, checkValue = true) {
  const declared = disposition(key);
  if (!declared)
    invalid({
      id: key,
      reason:
        validateDeclaredWorkRecord(key, value) ?? "WORK_VALUE_DISPOSITION",
    });
  let repaired = false;
  if (declared.convert && checkValue) {
    if (
      key.startsWith("issue:") &&
      isObject(value) &&
      value.status === "closed" &&
      value.receipt === undefined &&
      value.withoutReceipt === undefined
    ) {
      value = { ...value, withoutReceipt: legacyCloseReason };
      repaired = true;
    }
    const repairedReasons = repairCappedReasons(key, value);
    if (repairedReasons !== value) {
      value = repairedReasons;
      repaired = true;
    }
    const reason = validateDeclaredWorkRecord(key, value);
    if (reason) invalid({ id: key, reason });
  }
  return { ...declared, value, repaired };
}
interface Repairs {
  records: number;
  historicalUpdates: number;
}

export function* workRecords(
  source: SqlDatabase,
  repairs?: Repairs,
): Generator<StateRecord> {
  let after: readonly string[] | undefined;
  for (;;) {
    const rows = source.all(
      `SELECT namespace,key,body FROM state_records${after ? " WHERE (namespace,key) > (?,?)" : ""} ORDER BY namespace,key LIMIT 128`,
      after,
    );
    for (const row of rows) {
      if (row.namespace !== namespace) continue;
      const record = parseRestoreJson(String(row.body)) as StateRecord;
      const admitted = admitSource(record.key, record.value);
      if (!admitted.convert) continue;
      if (admitted.repaired && repairs) repairs.records++;
      yield { ...record, value: admitted.value };
    }
    if (rows.length < 128) return;
    after = [String(rows.at(-1)!.namespace), String(rows.at(-1)!.key)];
  }
}

function* floorValues(found: NumberedSummary) {
  for (const [prefix, summary] of [
    [numbered.prefix, found] as const,
    ...(found.groups ?? []),
  ]) {
    const needed = Math.max(summary.highest, summary.earlier);
    const key = `allocation:${prefix}`;
    const value = { prefix, number: needed };
    admitSource(key, value);
    yield [key, value] as const;
  }
}

export function importFloorBaseline(
  source: SqlDatabase,
  eventHighWaterMark: number,
) {
  return floorValues(
    verifyEventDerivedState(source, eventHighWaterMark, undefined, numbered)!,
  );
}

export function verifySourceSchema(source: SqlDatabase, schema: SqlDatabase) {
  const queries = [
    "SELECT CAST(user_version AS TEXT) AS version FROM pragma_user_version",
    "SELECT id FROM state_migrations ORDER BY id",
    "SELECT namespace,table_name,reviewed_digest FROM state_domains ORDER BY table_name",
    "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' OR type IN ('trigger','view') ORDER BY type,name",
  ];
  const labels = [
    "user_version",
    "state_migrations",
    "state_domains",
    "schema",
  ];
  for (const [index, sql] of queries.entries()) {
    const actual = source.all(sql);
    if (canonicalJson(actual) === canonicalJson(schema.all(sql))) continue;
    if (index === 3) {
      const expected = new Map(
        schema
          .all(sql)
          .map((row) => [
            `${String(row.type)}:${String(row.name)}`,
            canonicalJson(row),
          ]),
      );
      const seen = new Set<string>();
      const differing: string[] = [];
      for (const row of actual) {
        const name = `${String(row.type)}:${String(row.name)}`;
        seen.add(name);
        if (expected.get(name) !== canonicalJson(row)) differing.push(name);
      }
      for (const name of expected.keys())
        if (!seen.has(name)) differing.push(name);
      differing.sort();
      const name = differing[0] ?? "schema";
      invalid(
        { id: name, reason: "unknown or different schema object" },
        `Unknown or different schema object ${name}`,
      );
    }
    invalid(
      {
        id: labels[index]!,
        reason: "schema differs from the supported schema",
      },
      `Unsupported schema: ${labels[index]!} differs from the supported schema`,
    );
  }
}

export function verifySource(
  source: SqlDatabase,
  manifest: SourceManifest,
  schema: SqlDatabase,
  retainWork = false,
) {
  try {
    if (
      !/^[a-f0-9]{64}$/.test(manifest.sha256) ||
      !Number.isSafeInteger(manifest.records) ||
      manifest.records < 0 ||
      !Number.isSafeInteger(manifest.eventHighWaterMark) ||
      manifest.eventHighWaterMark < 0 ||
      !Number.isFinite(Date.parse(manifest.at)) ||
      new Date(manifest.at).toISOString() !== manifest.at
    )
      invalid();
    verifySourceSchema(source, schema);
    assertNoCheckpoint(source);
    let sequence = 0;
    const repaired: Repairs = { records: 0, historicalUpdates: 0 };
    for (;;) {
      const events = source.all(
        "SELECT sequence,namespace,key,body FROM state_events WHERE sequence>? ORDER BY sequence LIMIT 128",
        [sequence],
      );
      for (const row of events) {
        if (row.namespace !== namespace) continue;
        const event = parseRestoreJson(String(row.body)) as StateEvent;
        const lease = event.type.startsWith(`${namespace}:lease.`);
        const key =
          lease && !disposition(event.key) && event.key.startsWith("issue:")
            ? event.key.slice(6)
            : event.key;
        if (
          admitSource(
            key,
            event.data,
            event.type === `${namespace}:record.updated@1`,
          ).repaired
        )
          repaired.historicalUpdates++;
      }
      if (events.length < 128) break;
      sequence = Number(events.at(-1)!.sequence);
    }
    const records = Number(
      source.get("SELECT COUNT(*) AS n FROM state_records")!.n,
    );
    let imported = 0;
    let retained: StateRecord[] | undefined = retainWork ? [] : undefined;
    let remaining = 32 * 1024 * 1024;
    for (const record of workRecords(source, repaired)) {
      imported++;
      if (retained) {
        remaining -= Buffer.byteLength(JSON.stringify(record));
        if (remaining < 0) retained = undefined;
        else retained.push(record);
      }
    }
    if (records !== manifest.records)
      invalid(
        {
          id: "state_records",
          reason: `manifest records ${manifest.records} actual ${records}`,
        },
        `Record count mismatch: manifest ${manifest.records} actual ${records}`,
      );
    const found = verifyEventDerivedState(
      source,
      manifest.eventHighWaterMark,
      undefined,
      numbered,
    )!;
    return {
      ...found,
      imported,
      repaired,
      retained,
      floors: [...floorValues(found)],
    };
  } catch (error) {
    if (error instanceof ForgeFailure && error.error.code === "INPUT_INVALID")
      throw error;
    return invalid();
  }
}

function leftBehind(source: SqlDatabase, manifest: SourceManifest) {
  const records = source
    .all(
      `SELECT namespace, CASE
      WHEN namespace='forge/check' AND key LIKE 'runs/%' THEN 'runs/*'
      WHEN namespace='forge/memory' AND key LIKE 'note/%' THEN 'note/*'
      WHEN namespace='forge/memory' AND key LIKE 'transfer/%' THEN 'transfer/*'
      WHEN namespace='forge/memory' AND key LIKE 'meta/%' THEN 'meta/*'
      WHEN namespace='forge/core-project' AND key='identity' THEN 'identity'
      ELSE 'other' END AS shape, COUNT(*) AS count
    FROM state_records WHERE namespace<>? GROUP BY namespace,shape ORDER BY namespace,shape`,
      [namespace],
    )
    .map((row) => ({
      namespace: String(row.namespace),
      shape: String(row.shape),
      count: Number(row.count),
    }));
  const local = source
    .all(
      "SELECT CASE WHEN key='autopilot:global' THEN 'autopilot-global' ELSE substr(key,1,instr(key,':')-1) END AS family,COUNT(*) AS count FROM state_records WHERE namespace=? GROUP BY family ORDER BY family",
      [namespace],
    )
    .flatMap((row) => {
      const name = String(row.family),
        entry = importDispositions[name];
      return entry?.convert === false
        ? [
            {
              namespace,
              shape: `${name}:*`,
              count: Number(row.count),
              reason: entry.reason,
            },
          ]
        : [];
    });
  const report = {
    format: "forge-current-left-behind/1",
    source: manifest,
    records: [...records, ...local],
    liveLeases: source.all("SELECT body FROM state_leases").reduce((n, row) => {
      const lease = parseRestoreJson(String(row.body)) as {
        releasedAt?: string;
        expiresAt: string;
      };
      return (
        n +
        Number(
          lease.releasedAt === undefined &&
            Date.parse(lease.expiresAt) > Date.parse(manifest.at),
        )
      );
    }, 0),
  };
  const bytes = canonicalJson(report);
  return {
    report,
    bytes,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

export function currentState(
  source: SqlDatabase,
  scratch: SqlDatabase,
  manifest: SourceManifest,
  limits: Limits,
): ReturnType<typeof projectSource>["summary"] {
  return projectSource(source, scratch, manifest, limits).summary;
}

export const projectSource: typeof projectVerifiedSource =
  projectVerifiedSource;

function projectVerifiedSource(
  source: SqlDatabase,
  scratch: SqlDatabase,
  manifest: SourceManifest,
  limits: Limits,
) {
  return scratch.transaction(() => {
    const nonempty = [
      "state_records",
      "state_events",
      "state_leases",
      "state_requests",
      "state_domains",
      ...Object.keys(checkpointTables),
    ].some((table) => scratch.get(`SELECT 1 FROM ${table} LIMIT 1`));
    if (nonempty) invalid();
    const found = verifySource(source, manifest, scratch, true);
    const cloud = durableStore({
      sql: {
        exec: (sql, ...bindings) => {
          const rows = scratch.all(
            sql,
            bindings.map((value) =>
              value instanceof ArrayBuffer ? new Uint8Array(value) : value,
            ),
          );
          return { toArray: () => rows.map((row) => ({ ...row })) };
        },
      },
      transactionSync: (body) => scratch.transaction(body),
      get: () => invalid(),
      kv: { put: () => invalid() },
      put: () => invalid(),
      delete: () => invalid(),
    });
    const owner = new StateOwner(cloud, {
      now: () => Date.parse(manifest.at),
    });
    owner.initialize([domain]);
    let records = 0,
      floors = 0;
    for (const record of found.retained ?? workRecords(source)) {
      owner.put(namespace, record.key, record.value, actor, {
        expectRevision: 0,
      });
      records++;
    }
    if (records !== found.imported) invalid();
    for (const [, { prefix, number }] of found.floors) {
      if (
        owner.seedNumberFloor(
          namespace,
          prefix,
          { highest: number, earlier: 0, floorRevision: 0 },
          actor,
          records + floors,
        )
      )
        floors++;
    }
    const events = records + floors;
    verifyEventDerivedState(scratch, events);
    for (const record of found.retained ?? workRecords(source))
      if (
        canonicalJson(owner.get(namespace, record.key)?.value) !==
        canonicalJson(record.value)
      )
        invalid();
    const usage = dumpUsage(scratch, limits);
    if (
      usage.bytes > limits.maxBytes ||
      Object.values(usage.rows).some((n) => n > limits.maxRows)
    )
      throw new ForgeFailure({
        code: "RESTORE_TOO_LARGE",
        message: "Current-state projection exceeds configured caps",
        retry: "never",
      });
    const summary = {
      records,
      floors,
      events,
      repaired: found.repaired,
      usage,
      leftBehind: leftBehind(source, manifest),
    };
    return { summary, numberFloors: found.floors, retained: found.retained };
  });
}

export function* pagesOf(
  scratch: SqlDatabase,
  limits: Limits,
): Generator<Page> {
  const read: SqlDatabase = {
    ...scratch,
    all: (sql, params) =>
      scratch
        .all(sql, params)
        .map((row) =>
          Object.fromEntries(
            Object.entries(row).map(([key, value]) => [
              key,
              typeof value === "bigint" && Number.isSafeInteger(Number(value))
                ? Number(value)
                : value,
            ]),
          ),
        ),
  };
  let cursor = "start";
  for (;;) {
    const page = parseDump(
      JSON.stringify(dumpPage(read, cursor, limits)),
    ) as Page;
    yield page;
    if (page.next === null) return;
    cursor = page.next;
  }
}
