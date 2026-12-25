import { createHash } from "node:crypto";
import { errorCode } from "../adapters/fs/durable-io.ts";
import { probeExecutable } from "../adapters/process/probe.ts";
import {
  readStoreCopy,
  StoreRestoringError,
} from "../adapters/store-sqlite/index.ts";
import { workFamilyDeclarations } from "../blocks/work/state-families.ts";
import { validateWorkRecord } from "../blocks/work/validation.ts";
import { canonicalJson, isObject } from "../core/config/pointer.ts";
import {
  assertStoreSchema,
  NewerStoreError,
  stateMigrations,
} from "../core/state/migrations.ts";
import { parseRestoreJson } from "../core/state/restore-json.ts";
import {
  validateLeaseRecord,
  validateStateRecord,
} from "../generated/validators.ts";
import type { SqlDatabase, SqlRow } from "../ports/store.ts";

export type MirrorRecord = {
  value: Record<string, unknown>;
  updatedAt: string;
};
type Approval = { id: string; projectId: string; scope?: string };
type Stamp = { revision: number; digest: string };
export type MirrorInventory = ReadonlyMap<string, Stamp>;

const digest = (value: unknown) =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");
const work = "forge/work";
const memory = "forge/memory";
const identity = "forge/core-project";
const words = (s: string) => new Set(s.split(" "));
const optionalMigrations = words(
  "002_state_events_key_index 004_state_checkpoint 005_state_events_namespace_index 007_record_checkpoint 008_record_checkpoint_reader 009_checkpoint_compaction 010_internal_namespaces 011_state_private 012_state_retired 013_store_generation",
);
const localWork = words(
  "landing reopen attempt evidence cleanup slots selection allocation autopilot autopilot-global autopilot-clock autopilot-ask autopilot-event autopilot-merge participant note bound-lane lane-evidence comment link",
);
const localMemory = words(
  "transfer meta replaced-by decision-id doc-sync doc-receipt note decision",
);
const knownFamilies = new Set([
  "forge/check/runs",
  identity + "/identity",
  ...Object.keys(workFamilyDeclarations).map((k) => work + "/" + k),
  ...[...localMemory].map((k) => memory + "/" + k),
]);

function unknownFamily(row: SqlRow) {
  return "unknown-" + digest([row.namespace, row.key]).slice(0, 12);
}

function refuse(family: string): never {
  throw new Error("Invalid mirror family " + family);
}

function parse(row: SqlRow, family: string) {
  try {
    return parseRestoreJson(String(row.body));
  } catch {
    return refuse(family);
  }
}

function* rows(db: SqlDatabase, leases: boolean) {
  const columns = leases
    ? "subject AS key,generation AS revision,body FROM state_leases"
    : "key,revision,body FROM state_records";
  const key = leases ? "subject" : "key";
  let last: SqlRow | undefined;
  for (;;) {
    const page: readonly SqlRow[] = db.all(
      `SELECT namespace,${columns}${last ? ` WHERE (namespace,${key}) > (?,?)` : ""} ORDER BY namespace,${key} LIMIT 128`,
      last ? [last.namespace!, last.key!] : [],
    );
    yield* page;
    if (page.length < 128) return;
    last = page.at(-1);
  }
}

function record(row: SqlRow, family: string) {
  const parsed = validateStateRecord(parse(row, family));
  if (!parsed.ok) refuse(family);
  const body = parsed.value;
  if (
    body.namespace !== row.namespace ||
    body.key !== row.key ||
    body.revision !== Number(row.revision)
  )
    refuse(family);
  return body;
}

function snapshot(db: SqlDatabase, approved: Approval) {
  assertStoreSchema(db);
  for (const { id } of stateMigrations)
    if (
      !optionalMigrations.has(id) &&
      !db.get("SELECT 1 FROM state_migrations WHERE id=?", [id])
    )
      throw new Error("Mirror requires migration " + id);
  const legacy = new Map<string, number>();
  const own = db.get(
    "SELECT * FROM state_records WHERE namespace=? AND key='identity'",
    [identity],
  );
  const project = own && record(own, identity).value;
  if (
    !approved.id ||
    !approved.projectId ||
    !isObject(project) ||
    project.id !== approved.id ||
    (project.projectId ?? project.id) !== approved.projectId
  )
    throw new Error("Project identity mismatch");
  const records = new Map<string, MirrorRecord>();
  const inventory = new Map<string, Stamp>();
  const excluded = new Map<string, number>();
  const skip = (name: string) => {
    excluded.set(name, (excluded.get(name) ?? 0) + 1);
  };
  for (const row of rows(db, false)) {
    const ns = String(row.namespace);
    const key = String(row.key);
    const revision = Number(row.revision);
    const prefix = key.split(/[:/]/, 1)[0]!;
    const label = ns + "/" + prefix;
    const family = knownFamilies.has(label) ? label : unknownFamily(row);
    if (
      (ns === identity && key === "identity") ||
      (ns === "forge/check" && prefix === "runs") ||
      (ns === work && localWork.has(prefix)) ||
      (ns === memory && localMemory.has(prefix))
    ) {
      skip(family);
      continue;
    }
    if (ns !== work || prefix !== "issue") refuse(family);
    const { value, updatedAt } = record(row, family);
    if (!isObject(value) || validateWorkRecord(key, value, legacy))
      refuse(family);
    const payload: MirrorRecord = { value, updatedAt };
    const id = ns + "/" + key;
    records.set(id, payload);
    inventory.set(id, { revision, digest: digest(payload) });
  }
  for (const row of rows(db, true)) {
    const family =
      row.namespace === work ? work + "/lease" : unknownFamily(row);
    const checked = validateLeaseRecord(parse(row, family));
    if (
      !checked.ok ||
      row.namespace !== work ||
      checked.value.subject !== row.key ||
      checked.value.generation !== Number(row.revision)
    )
      refuse(family);
    skip(family);
  }
  const eventHighWaterMark = Number(
    db.get("SELECT sequence FROM state_retention WHERE id=1")?.sequence,
  );
  if (!Number.isSafeInteger(eventHighWaterMark) || eventHighWaterMark < 0)
    refuse("state_retention");
  const hash = createHash("sha256");
  for (const key of [...inventory.keys()].sort())
    hash.update(canonicalJson([key, inventory.get(key)]));
  return {
    records,
    sourceInventory: inventory,
    excluded,
    legacy,
    eventHighWaterMark,
    sourceDigest: hash.digest("hex"),
  };
}

function sourceFailure(error: unknown, refusal: unknown) {
  if (error instanceof StoreRestoringError)
    return new StoreRestoringError(error.message);
  if (error instanceof NewerStoreError)
    return new Error("Mirror source store was written by a newer Forge");
  const code = errorCode(error);
  if (error instanceof Error && error === refusal && code === undefined) {
    Reflect.deleteProperty(error, "cause");
    return error;
  }
  const message =
    "Mirror source store could not be read; check that it is a readable store file";
  return code && /^[A-Z][A-Z0-9_]*$/.test(code)
    ? Object.assign(new Error(`${message} (${code})`), { code })
    : new Error(message);
}

export async function readMirrorSource(
  path: string,
  approved: Approval,
): Promise<{
  records: Map<string, MirrorRecord>;
  sourceInventory: Map<string, Stamp>;
  excluded: Map<string, number>;
  legacy: Map<string, number>;
  eventHighWaterMark: number;
  sourceDigest: string;
}> {
  let refusal: unknown;
  try {
    return await readStoreCopy(
      path,
      (db) => {
        try {
          return snapshot(db, approved);
        } catch (error) {
          refusal = error;
          throw error;
        }
      },
      probeExecutable,
    );
  } catch (error) {
    throw sourceFailure(error, refusal);
  }
}

export function mirrorDelta(
  previous: MirrorInventory,
  current: MirrorInventory,
): { upserts: string[]; deletions: string[] } {
  const upserts: string[] = [];
  const deletions: string[] = [];
  for (const [key, stamp] of current) {
    const old = previous.get(key);
    if (old?.revision !== stamp.revision || old.digest !== stamp.digest)
      upserts.push(key);
  }
  for (const key of previous.keys()) if (!current.has(key)) deletions.push(key);
  return { upserts, deletions };
}
