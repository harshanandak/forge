import { copyFileSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { createSqliteStore } from "../adapters/store-sqlite/index.ts";
import {
  validateDeclaredWorkRecord,
  workFamilyDeclarations,
} from "../blocks/work/state-families.ts";
import { canonicalJson, isObject } from "../core/config/pointer.ts";
import { parseRestoreJson } from "../core/state/restore-json.ts";
import {
  validateLeaseRecord,
  validateStateRecord,
} from "../generated/validators.ts";
import type { SqlDatabase, SqlRow } from "../ports/store.ts";

type Approval = { id: string; projectId: string; scope?: string };
type Stamp = { revision: number; digest: string };
export type MirrorInventory = ReadonlyMap<string, Stamp>;
const digest = (value: unknown) =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");
const work = "forge/work";
const memory = "forge/memory";
const identity = "forge/core-project";
const words = (s: string) => new Set(s.split(" "));
const localWork = words(
  "landing reopen attempt evidence cleanup slots selection allocation autopilot autopilot-global autopilot-clock autopilot-ask autopilot-event autopilot-merge participant note bound-lane lane-evidence",
);
const localMemory = words(
  "transfer meta replaced-by decision-id doc-sync doc-receipt",
);
const noteFields = words(
  "text createdAt createdAtApprox changedAt textAt versionApproval scope kind date rawTrail tags links previous textRevision replaces restoredReplaces restored from deleted proposedForget movedTo forgotten approval status proposal rejectedProposals",
);
const decisionFields = words(
  "id number title text consequences premises assumptions evidence rejectedAlternatives revisitTrigger rawTrail status proposedAt approval supersedes supersededBy pendingDocTargets",
);
const lists = words("tags links premises assumptions evidence rawTrail");
const noteKeys =
  "text tags links kind scope createdAt changedAt date proposedForget";
const decisionKeys =
  "id title text status proposedAt consequences premises assumptions evidence rejectedAlternatives revisitTrigger rawTrail";
const knownFamilies = new Set([
  "forge/check/runs",
  identity + "/identity",
  ...Object.keys(workFamilyDeclarations).map((k) => work + "/" + k),
  ...[...localMemory, "note", "decision"].map((k) => memory + "/" + k),
]);
function pick(v: Record<string, unknown>, keys: string, family: string) {
  const out: Record<string, unknown> = {};
  for (const k of keys.split(" ")) {
    const x = v[k];
    if (x === undefined) continue;
    if (lists.has(k)) {
      if (!Array.isArray(x) || x.some((item) => typeof item !== "string"))
        refuse(family);
    } else if (k === "rejectedAlternatives") {
      if (
        !Array.isArray(x) ||
        x.some(
          (item) =>
            !isObject(item) ||
            Object.keys(item).length !== 2 ||
            typeof item.alternative !== "string" ||
            typeof item.reason !== "string",
        )
      )
        refuse(family);
    } else if (k === "proposedForget" ? x !== true : typeof x !== "string")
      refuse(family);
    out[k] = x;
  }
  return out;
}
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
function snapshot(db: SqlDatabase, approved: Approval, now: number) {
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
  const records = new Map<string, unknown>();
  const inventory = new Map<string, Stamp>();
  const excluded = new Map<string, number>();
  function skip(name: string) {
    excluded.set(name, (excluded.get(name) ?? 0) + 1);
  }
  function add(key: string, revision: number, value: unknown) {
    records.set(key, value);
    inventory.set(key, { revision, digest: digest(value) });
  }
  for (const row of rows(db, false)) {
    const ns = String(row.namespace),
      key = String(row.key),
      revision = Number(row.revision);
    const prefix = key.split(/[:/]/, 1)[0]!;
    const label = ns + "/" + prefix;
    const family = knownFamilies.has(label) ? label : unknownFamily(row);
    const id = ns + "/" + key;
    const { value, updatedAt, updatedBy } = record(row, family);
    if (
      (ns === identity && key === "identity") ||
      (ns === "forge/check" && /^runs\/.+/.test(key))
    ) {
      skip(family);
      continue;
    }
    const save = (payload: unknown) =>
      add(id, revision, { value: payload, updatedAt });
    if (ns === work) {
      const name = Object.keys(workFamilyDeclarations).find(
        (n) => workFamilyDeclarations[n]!.key.exec(key)?.[0] === key,
      );
      if (!name || validateDeclaredWorkRecord(key, value)) refuse(family);
      if (!["issue", "comment", "link"].includes(name)) {
        if (!localWork.has(name)) refuse(family);
        skip(ns + "/" + name);
        continue;
      }
      if (!isObject(value)) refuse(family);
      if (name === "comment") {
        if (Object.keys(value).length > 2) skip(ns + "/comment-payload");
        save({ id: value.id, body: value.body, updatedBy });
      } else save(value);
      continue;
    }
    if (ns !== memory) refuse(family);
    if (
      localMemory.has(prefix) &&
      key.startsWith(prefix + "/") &&
      key.length > prefix.length + 1
    ) {
      skip(family);
      continue;
    }
    if (
      !/^(note|decision)\/[0-9]{9,}$/.test(key) ||
      !isObject(value) ||
      typeof value.text !== "string"
    )
      refuse(family);
    const note = prefix === "note";
    const allowed = note ? noteFields : decisionFields;
    if (Object.keys(value).some((k) => !allowed.has(k))) refuse(family);
    if (note) {
      if (
        !Array.isArray(value.previous) ||
        (value.deleted !== undefined && value.deleted !== true) ||
        !Array.isArray(value.tags) ||
        !Array.isArray(value.links) ||
        (value.kind !== undefined &&
          value.kind !== "note" &&
          value.kind !== "brainstorm") ||
        (value.scope !== undefined && typeof value.scope !== "string")
      )
        refuse(family);
      if (
        value.deleted === true ||
        value.forgotten !== undefined ||
        value.scope === "general" ||
        (value.scope !== undefined &&
          value.scope !== (approved.scope ?? approved.projectId))
      ) {
        skip(family);
        continue;
      }
      save({ kind: "note", ...pick(value, noteKeys, family) });
    } else {
      if (
        value.number !== Number(key.slice(9)) ||
        typeof value.id !== "string" ||
        typeof value.title !== "string" ||
        typeof value.status !== "string" ||
        !["proposed", "adopted", "superseded"].includes(value.status)
      )
        refuse(family);
      save({ number: value.number, ...pick(value, decisionKeys, family) });
    }
  }
  for (const row of rows(db, true)) {
    const family =
      row.namespace === work ? work + "/lease" : unknownFamily(row);
    const checked = validateLeaseRecord(parse(row, family));
    if (!checked.ok || row.namespace !== work) refuse(family);
    const lease = checked.value;
    if (
      lease.subject !== row.key ||
      lease.generation !== Number(row.revision) ||
      !Number.isFinite(Date.parse(lease.expiresAt))
    )
      refuse(family);
    if (lease.releasedAt !== undefined || Date.parse(lease.expiresAt) <= now) {
      skip(lease.releasedAt !== undefined ? "released-lease" : "expired-lease");
      continue;
    }
    if (!/^issue:work-[1-9]\d*$/.test(String(row.key))) {
      skip(family);
      continue;
    }
    const { subject, expiresAt } = lease;
    add(family + "/" + subject, 1, { subject, expiresAt });
  }
  const eventHighWaterMark = Number(
    db.get("SELECT sequence FROM state_retention WHERE id=1")?.sequence,
  );
  if (!Number.isSafeInteger(eventHighWaterMark) || eventHighWaterMark < 0)
    refuse("state_retention");
  const hash = createHash("sha256");
  for (const key of [...inventory.keys()].sort())
    hash.update(canonicalJson([key, inventory.get(key)]));
  const result = { records, inventory, excluded, eventHighWaterMark };
  return { ...result, digest: hash.digest("hex") };
}
export async function readMirrorSource(
  path: string,
  approved: Approval,
  now: number,
) {
  if (!Number.isFinite(now)) throw new Error("Invalid mirror time");
  const root = mkdtempSync(join(tmpdir(), "mirror-"));
  try {
    const source = resolve(path),
      file = join(root, "store.sqlite");
    function stamp(suffix: string) {
      const opts = { bigint: true, throwIfNoEntry: false } as const;
      const info = lstatSync(source + suffix, opts);
      if (!info) return undefined;
      if (!info.isFile()) throw new Error("Invalid mirror file");
      return [info.dev, info.ino, info.size, info.ctimeNs].join("/");
    }
    try {
      const before = stamp(""),
        wal = stamp("-wal");
      if (stamp("-journal") && !wal)
        return await readStore(source, approved, now);
      copyFileSync(source, file);
      if (wal) copyFileSync(source + "-wal", file + "-wal");
      if (before !== stamp("") || wal !== stamp("-wal") || stamp("-journal"))
        throw new Error();
    } catch {
      throw new Error("Cannot snapshot mirror source");
    }
    return await readStore(file, approved, now);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
async function readStore(file: string, approved: Approval, now: number) {
  const opened = await createSqliteStore(dirname(file)).open({
    path: file,
    readOnly: true,
  });
  if (!opened.ok) throw new Error("Cannot open mirror source");
  try {
    const db = opened.handle.value;
    if (!db.readSnapshot) throw new Error("Snapshot unavailable");
    return db.readSnapshot(() => snapshot(db, approved, now)).value;
  } finally {
    await opened.handle.close();
  }
}
export function mirrorDelta(
  previous: MirrorInventory,
  current: MirrorInventory,
) {
  const upserts: string[] = [],
    deletions: string[] = [];
  for (const [key, stamp] of current) {
    const old = previous.get(key);
    if (old?.revision !== stamp.revision || old.digest !== stamp.digest)
      upserts.push(key);
  }
  for (const key of previous.keys()) if (!current.has(key)) deletions.push(key);
  return { upserts, deletions };
}
