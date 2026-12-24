import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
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
const approvedBlockManifests = new Map([[work, workFamilyDeclarations]]);
const localWork = new Set(
  "landing reopen attempt evidence cleanup slots selection allocation autopilot autopilot-global autopilot-clock autopilot-ask autopilot-event autopilot-merge participant note bound-lane lane-evidence".split(
    " ",
  ),
);
const localMemory = new Set([
  "transfer",
  "meta",
  "replaced-by",
  "decision-id",
  "doc-sync",
  "doc-receipt",
]);
const noteFields = new Set(
  "text createdAt createdAtApprox changedAt textAt versionApproval scope kind date rawTrail tags links previous textRevision replaces restoredReplaces restored from deleted proposedForget movedTo forgotten approval status proposal rejectedProposals".split(
    " ",
  ),
);
const decisionFields = new Set(
  "id number title text consequences premises assumptions evidence rejectedAlternatives revisitTrigger rawTrail status proposedAt approval supersedes supersededBy pendingDocTargets".split(
    " ",
  ),
);
function validDecisionDetails(value: Record<string, unknown>) {
  for (const key of [
    "consequences",
    "revisitTrigger",
    "proposedAt",
    "supersedes",
    "supersededBy",
  ]) {
    if (value[key] !== undefined && typeof value[key] !== "string")
      return false;
  }
  for (const key of [
    "premises",
    "assumptions",
    "evidence",
    "rawTrail",
    "pendingDocTargets",
  ]) {
    const items = value[key];
    if (
      items !== undefined &&
      !(Array.isArray(items) && items.every((item) => typeof item === "string"))
    )
      return false;
  }
  const alternatives = value.rejectedAlternatives;
  if (
    alternatives !== undefined &&
    !(
      Array.isArray(alternatives) &&
      alternatives.every(
        (item) =>
          isObject(item) &&
          Object.keys(item).length === 2 &&
          typeof item.alternative === "string" &&
          typeof item.reason === "string",
      )
    )
  )
    return false;
  const approval = value.approval;
  return (
    approval === undefined ||
    (isObject(approval) &&
      Object.keys(approval).length === 3 &&
      typeof approval.at === "string" &&
      ((approval.by === "owner" && typeof approval.quote === "string") ||
        (approval.by === "agent" && typeof approval.reason === "string")))
  );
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
  const body = parse(row, family);
  if (
    !isObject(body) ||
    !validateStateRecord(body).ok ||
    body.namespace !== row.namespace ||
    body.key !== row.key ||
    body.revision !== Number(row.revision)
  )
    refuse(family);
  return body.value;
}
function snapshot(db: SqlDatabase, approved: Approval, now: number) {
  const own = db.get(
    "SELECT * FROM state_records WHERE namespace=? AND key='identity'",
    [identity],
  );
  const project = own && record(own, identity);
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
    const family = ns + "/" + prefix;
    const id = ns + "/" + key;
    if (ns === identity && key === "identity") {
      skip(family);
      continue;
    }
    const value = record(row, family);
    if (ns === "forge/check" && /^runs\/.+/.test(key)) {
      skip(family);
      continue;
    }
    const families = approvedBlockManifests.get(ns);
    if (families) {
      const name = Object.keys(families).find(
        (n) => families[n]!.key.exec(key)?.[0] === key,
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
        add(id, revision, { id: value.id, body: value.body });
      } else add(id, revision, value);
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
    if (
      Object.keys(value).some(
        (k) => !(note ? noteFields : decisionFields).has(k),
      )
    )
      refuse(family);
    if (note) {
      if (
        !Array.isArray(value.previous) ||
        (value.deleted !== undefined && value.deleted !== true) ||
        ![value.tags, value.links].every(
          (a) => Array.isArray(a) && a.every((v) => typeof v === "string"),
        ) ||
        (value.scope !== undefined && typeof value.scope !== "string")
      )
        refuse(family);
      if (
        value.deleted === true ||
        value.scope === "general" ||
        (value.scope !== undefined &&
          value.scope !== (approved.scope ?? approved.projectId))
      ) {
        skip(family);
        continue;
      }
      add(id, revision, {
        text: value.text,
        tags: value.tags,
        links: value.links,
      });
    } else {
      if (
        value.number !== Number(key.slice(9)) ||
        typeof value.id !== "string" ||
        typeof value.title !== "string" ||
        typeof value.status !== "string" ||
        !["proposed", "adopted", "superseded"].includes(value.status) ||
        !validDecisionDetails(value)
      )
        refuse(family);
      add(id, revision, value);
    }
  }
  for (const row of rows(db, true)) {
    const family = String(row.namespace) + "/lease";
    const lease = parse(row, family);
    if (
      row.namespace !== work ||
      !isObject(lease) ||
      !validateLeaseRecord(lease).ok ||
      lease.subject !== row.key ||
      lease.generation !== Number(row.revision) ||
      typeof lease.expiresAt !== "string" ||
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
    add(family + "/" + String(row.key), 1, {
      subject: lease.subject,
      expiresAt: lease.expiresAt,
    });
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
    inventory,
    excluded,
    eventHighWaterMark,
    digest: hash.digest("hex"),
  };
}
export async function readMirrorSource(
  path: string,
  approved: Approval,
  now: number,
) {
  if (!Number.isFinite(now)) throw new Error("Invalid mirror time");
  const file = resolve(path);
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
