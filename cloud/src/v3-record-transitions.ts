import { changedDependencies, checkedDepInput } from "./issue-dep.ts";
import {
  issueDigest,
  syncedIssue,
} from "../../src/blocks/work/v3-issue-digest.ts";
import {
  canonicalJson,
  digestValue,
  isObject,
} from "../../src/core/config/pointer.ts";
import type { Actor, LeaseRecord } from "../../src/generated/types.ts";
import * as validators from "../../src/generated/validators.ts";
import { validateActor } from "../../src/generated/validators.ts";
import { configured, holds, shownId, shownItem } from "./issue-read.ts";
import {
  receiptScope,
  scopeRequestId,
  type ReceiptPrincipal,
} from "./issue-request-id.ts";
import {
  decodeEvidence,
  deliveryMatches,
  evidenceEligible,
  evidenceReceiptId,
  type EvidenceReceipt,
} from "./v3-evidence.ts";
import { checkedUpdateInput } from "./issue-update.ts";
import { isNat, trackerValid } from "./v3-authority.ts";
import {
  decisionEffect,
  decisionEvent,
  noteEffect,
  noteEvent,
  forgetEffect,
  forgetEvent,
  memorySlotValid,
  sharedNoteMatches,
  type MemoryWrite,
  type NoteValue,
} from "./v3-memory.ts";
import {
  blockEffect,
  blockEvent,
  blockResult,
  blockSlotKey,
  blockSlotValid,
  type BlockValue,
  type BlockWrite,
} from "./v3-block.ts";
import {
  headEffect,
  headEvent,
  headSlotKey,
  headSlotValid,
  revisionOf,
  type HeadValue,
  type HeadWrite,
} from "./v3-issue-head.ts";
import type { Frame, V3Image } from "./v3-store.ts";

type RecordValue = { revision: number } & (
  { value: unknown; updatedAt?: string } | { deleted: true }
);
type Change = { key: string; value: RecordValue };

const unstamped = ({ key, value }: Change): Change => ({
  key,
  value:
    "value" in value
      ? { revision: value.revision, value: value.value }
      : { revision: value.revision, deleted: true },
});

const stamped = ({ key, value }: Change, updatedAt: string): Change => ({
  key,
  value: "value" in value ? { ...value, updatedAt } : value,
});

export type Touch = { revision: number; updatedAt: string };

export function noteTouch(touched: Map<string, Touch>, outcome: unknown) {
  if (!isObject(outcome) || outcome.status !== "ok") return;
  const { scope, result } = outcome;
  if (!isObject(scope) || scope.family !== "command") return;
  if (!trackerValid(result)) return;
  const { id, revision, updatedAt } = result as Touch & {
    id: string;
  };
  const key = `r${id.replace(/^.*-/, "")}`;
  if (!recordNumber(key)) return;
  if ((touched.get(key)?.revision ?? 0) < revision)
    touched.set(key, { revision, updatedAt });
}

export function recordNumber(key: string): number {
  const number = Number(key.slice(1));
  return isNat(number) && key === `r${number}` ? number : 0;
}

export interface Links {
  dependsOn: string[];
  parent?: string;
}

export const shownLinks = (
  { dependsOn, parent }: Links,
  prefix: string,
): Links => ({
  dependsOn: dependsOn.map((id) => shownId(id, prefix)),
  ...(parent === undefined ? {} : { parent: shownId(parent, prefix) }),
});

const IMPORT_PRINCIPAL: ReceiptPrincipal = ["owner", "laptop", "v3-import"];
const IMPORT_SCOPE = receiptScope(IMPORT_PRINCIPAL);

function isImportCreate(
  outcome: NonNullable<Frame["outcome"]>,
  number: number,
): boolean {
  const raw = `import-create-${number}`;
  return (
    outcome.id === scopeRequestId("command", IMPORT_PRINCIPAL, raw) &&
    outcome.fingerprint ===
      canonicalJson({
        scope: IMPORT_SCOPE,
        input: digestValue({ op: raw, input: {} }),
      }) &&
    outcome.scope.family === "command" &&
    outcome.scope.version === IMPORT_SCOPE.version &&
    outcome.scope.principal === IMPORT_SCOPE.principal
  );
}

function linksValid(
  { dependsOn, parent }: Links,
  number: number,
  imported: boolean,
): boolean {
  const links = parent === undefined ? dependsOn : [...dependsOn, parent];
  return links.every((id) => {
    const linked = recordNumber(`r${id.slice(5)}`);
    return (
      id === `work-${linked}` &&
      linked > 0 &&
      (imported ? linked !== number : linked < number)
    );
  });
}

export function createdResult(frame: Frame, number: number, input: unknown) {
  if (!isObject(input) || !frame.outcome) return undefined;
  const { id, prefix, ...item } = input as Record<string, string>;
  const links = input as unknown as Links;
  const updatedAt = new Date(frame.time).toJSON();
  const imported = isImportCreate(frame.outcome, number);
  try {
    const shown = {
      ...item,
      ...shownLinks(links, prefix!),
      id: `${prefix}-${number}`,
      revision: 1,
      updatedAt,
    };
    const legacy = imported
      ? { ...item, id: `${prefix}-${number}`, revision: 1, updatedAt }
      : undefined;
    const matched = resultMatches(frame.outcome, shown)
      ? shown
      : legacy !== undefined && resultMatches(frame.outcome, legacy)
        ? legacy
        : undefined;
    return id === `work-${number}` &&
      item.createdAt === updatedAt &&
      linksValid(links, number, imported) &&
      matched !== undefined &&
      trackerValid(shown) &&
      trackerValid(matched)
      ? matched
      : undefined;
  } catch {
    return undefined;
  }
}

type CommentValue = {
  readonly id: string;
  readonly body: string;
  readonly updatedAt: string;
  readonly updatedBy?: Actor;
};
type CommentWrite = {
  key: string;
  value: CommentValue | { readonly floor: number };
};

export function commentGeneration(
  lease: unknown,
  time: number,
): number | undefined {
  return isObject(lease) &&
    holds(lease, time) &&
    typeof lease.generation === "number"
    ? lease.generation
    : undefined;
}

export function commentEffect({
  generation,
  id,
  body,
  actor,
  floor,
  time,
  prefix,
}: {
  id: string;
  body: string;
  actor: Actor;
  floor: number;
  time: number;
  prefix: string;
  generation?: number | undefined;
}): {
  events: Record<string, unknown>[];
  writes: CommentWrite[];
  result: { id: string; commentId: string; generation?: number };
} {
  const number = Number(id.slice(5));
  const next = floor + 1;
  const updatedAt = new Date(time).toJSON();
  const grant = generation === undefined ? {} : { generation };
  const commentKey = `comment:${id}:${next}`;
  const value = { id, body, updatedAt, updatedBy: actor };
  return {
    events: [{ key: commentKey, prefix, body, actor, ...grant }],
    writes: [
      { key: `c${number}.${next}`, value },
      { key: `c${number}`, value: { floor: next } },
    ],
    result: { id: shownId(id, prefix), commentId: commentKey, ...grant },
  };
}

type LinkValue = {
  readonly id: string;
  readonly relation: string;
  readonly url: string;
  readonly updatedAt: string;
  readonly updatedBy?: Actor;
};
type LinkWrite = {
  key: string;
  value: LinkValue | { readonly floor: number };
};

export function linkEffect({
  id,
  relation,
  url,
  actor,
  floor,
  time,
  prefix,
}: {
  id: string;
  relation: string;
  url: string;
  actor: Actor;
  floor: number;
  time: number;
  prefix: string;
}): {
  events: Record<string, unknown>[];
  writes: LinkWrite[];
  result: Record<string, unknown>;
} {
  const number = Number(id.slice(5));
  const next = floor + 1;
  const updatedAt = new Date(time).toJSON();
  const linkKey = `link:${id}:${next}`;
  const value = { id, relation, url, updatedAt, updatedBy: actor };
  return {
    events: [{ key: linkKey, prefix, relation, url, actor }],
    writes: [
      { key: `l${number}.${next}`, value },
      { key: `l${number}`, value: { floor: next } },
    ],
    result: {
      namespace: "forge/work",
      key: linkKey,
      revision: 1,
      value: { id, relation, url },
      updatedAt,
      updatedBy: actor,
    },
  };
}

function checkedUpdatePatch(
  patch: Record<string, unknown>,
  id: string,
  expectRevision: number,
) {
  const {
    id: _id,
    expectRevision: _revision,
    ...fields
  } = checkedUpdateInput({ ...patch, id, expectRevision });
  return fields;
}

type Update = {
  key: string;
  prefix: string;
  expectRevision: number;
  patch: Readonly<Record<string, unknown>>;
};

export function updateEffect(
  event: Update,
  current: Record<string, unknown>,
  time: number,
  lease: unknown,
) {
  const { key, prefix, expectRevision, patch } = event;
  const id = `work-${key.slice(1)}`;
  const value = { ...current, ...patch };
  const revision = expectRevision + 1;
  const updatedAt = new Date(time).toJSON();
  const record = {
    namespace: "forge/work",
    key: `issue:${id}`,
    value,
    revision,
    updatedAt,
  };
  return {
    events: [{ ...event, revision }],
    changes: [{ key, value: { revision, value, updatedAt } }],
    result: shownItem(
      record,
      id,
      isObject(lease) ? lease : undefined,
      time,
      prefix,
    ),
  };
}

export function depEffect(
  event: Update,
  current: Record<string, unknown>,
  time: number,
  lease: unknown,
  load: V3Image["load"],
) {
  const { key, prefix, expectRevision, patch } = event;
  const id = `work-${key.slice(1)}`;
  const { target, action } = checkedDepInput({ ...patch, id, expectRevision });
  if (!/^work-\d+$/.test(target)) throw new Error("Invalid dependency");
  const dependsOn = changedDependencies(
    (next) => {
      const value = load("record", `r${next.slice(5)}`);
      return (value as Links | undefined)?.dependsOn;
    },
    id,
    current.dependsOn as string[],
    target,
    action,
    prefix,
  );
  const effect = updateEffect(
    { ...event, patch: { dependsOn } },
    current,
    time,
    lease,
  );
  return {
    ...effect,
    events: [
      {
        key,
        prefix,
        expectRevision,
        patch: { target, action },
        revision: expectRevision + 1,
      },
    ],
  };
}

type Close = {
  key: string;
  prefix: string;
  revision: number;
  withoutReceipt?: string;
  receipt?: string;
  reason?: string;
};

export function closeEffect(
  event: Close,
  current: Record<string, unknown>,
  time: number,
  lease: unknown,
) {
  const { key, prefix, revision, withoutReceipt, receipt, reason } = event;
  const id = `work-${key.slice(1)}`;
  const {
    receipt: _receipt,
    withoutReceipt: _exemption,
    ...previous
  } = current;
  const updatedAt = new Date(time).toJSON();
  const value = {
    ...previous,
    status: "closed",
    ...(receipt === undefined ? { withoutReceipt } : { receipt }),
    ...(reason === undefined ? {} : { closeReason: reason }),
  };
  const record = {
    namespace: "forge/work",
    key: `issue:${id}`,
    value,
    revision,
    updatedAt,
  };
  return {
    events: [{ ...event }],
    changes: [{ key, value: { revision, value, updatedAt } }],
    result: shownItem(
      record,
      id,
      isObject(lease) ? lease : undefined,
      time,
      prefix,
    ),
  };
}

const keysOfCommentFloor = (value: Record<string, unknown>) =>
  Object.keys(value).sort().join();

export const resultMatches = (
  { result, resultDigest }: NonNullable<Frame["outcome"]>,
  expected: unknown,
) => (resultDigest ?? digestValue(result)) === digestValue(expected);

type ReadRecord = (key: string) => { readonly revision?: number } | undefined;
export function applyEffect(
  events: readonly unknown[],
  time: number,
  floor: number,
  read: ReadRecord,
  refuse: () => Error,
  head?: number,
) {
  if (!events.length || events.length > 100) throw refuse();
  const changes: Change[] = [];
  const items: { key: string; revision: number; digest: string | null }[] = [];
  const pending = new Map<string, boolean>();
  const references: string[] = [];
  const updatedAt = new Date(time).toISOString();
  let batchPrefix: string | undefined;
  for (const event of events) {
    if (!isObject(event)) throw refuse();
    const { key, op, prefix, value, digest, revision } = event;
    if (
      typeof key !== "string" ||
      !recordNumber(key) ||
      pending.has(key) ||
      !isNat(revision)
    )
      throw refuse();
    const prior = read(key);
    if (
      (prior && "deleted" in prior) ||
      revision !== (prior?.revision ?? 0) + 1
    )
      throw refuse();
    const fields = Object.keys(event).sort().join();
    pending.set(key, op === "put");
    if (op === "delete") {
      if (!prior || fields !== "key,op,revision") throw refuse();
      changes.push({ key, value: { revision, deleted: true } });
      items.push({ key, revision, digest: null });
      continue;
    }
    if (
      op !== "put" ||
      fields !== "digest,key,op,prefix,revision,value" ||
      typeof prefix !== "string" ||
      (batchPrefix !== undefined && batchPrefix !== prefix) ||
      !isObject(value) ||
      typeof digest !== "string"
    )
      throw refuse();
    batchPrefix = prefix;
    const id = "work-" + key.slice(1);
    try {
      configured(prefix);
      if (
        canonicalJson(syncedIssue(value, prefix)) !== canonicalJson(value) ||
        issueDigest(value, prefix) !== digest
      )
        throw refuse();
      shownItem(
        {
          namespace: "forge/work",
          key: "issue:" + id,
          value,
          revision,
          updatedAt,
        },
        id,
        undefined,
        time,
        prefix,
      );
    } catch {
      throw refuse();
    }
    const { dependsOn, parent } = value as unknown as Links;
    if (
      !linksValid(
        { dependsOn, ...(parent === undefined ? {} : { parent }) },
        recordNumber(key),
        true,
      )
    )
      throw refuse();
    references.push(...dependsOn);
    if (parent !== undefined) references.push(parent);
    floor = Math.max(floor, recordNumber(key));
    changes.push({ key, value: { value, revision, updatedAt } });
    items.push({ key, revision, digest });
  }
  for (const id of references) {
    const key = "r" + id.slice(5);
    const prior = read(key);
    if (!(pending.get(key) ?? (prior && !("deleted" in prior)))) throw refuse();
  }
  return {
    floor,
    changes,
    result: {
      applied: items.length,
      items,
      ...(head === undefined ? {} : { head }),
    },
  };
}

export function closeHistory(
  current: Record<string, unknown>,
  closedBy?: LeaseRecord["holder"],
) {
  const { receipt, withoutReceipt, closeReason } = current;
  return {
    ...(closedBy && { closedBy }),
    ...(receipt !== undefined && { receipt }),
    ...(withoutReceipt !== undefined && { withoutReceipt }),
    ...(closeReason !== undefined && { closeReason }),
  };
}

export function reopenEffect(
  event: {
    key: string;
    prefix: string;
    expectRevision: number;
    actor: Actor;
    reason: string;
    lastChangedAt: string;
  } & ReturnType<typeof closeHistory>,
  current: Record<string, unknown>,
  time: number,
  load: V3Image["load"],
) {
  const { key, prefix, expectRevision, actor, reason, ...historyFields } =
    event;
  const number = key.slice(1),
    id = "work-" + number;
  const {
    receipt: _receipt,
    withoutReceipt: _without,
    closeReason: _reason,
    ...previous
  } = current;
  const value = { ...previous, status: "open" };
  const updatedAt = new Date(time).toJSON();
  const stored = load("comment", "c" + number) as { floor: number } | undefined;
  const comment = { id, prefix, time, actor, floor: stored?.floor ?? 0 };
  const history = commentEffect({
    ...comment,
    body: canonicalJson({ reopenedAt: updatedAt, ...historyFields }),
  });
  const explanation = commentEffect({
    ...comment,
    floor: comment.floor + 1,
    body: reason,
  });
  return {
    events: [event],
    changes: [
      { key, value: { revision: expectRevision + 1, value, updatedAt } },
    ],
    comments: [history.writes[0]!, ...explanation.writes],
    result: history.result,
  };
}

export function verifyRecordFrame(
  frame: Frame,
  floor: number,
  read: (key: string) => { readonly revision?: number } | undefined,
  refuse: () => Error,
  load: V3Image["load"],
): {
  floor: number;
  changes: { key: string; value: RecordValue }[];
  comments: CommentWrite[];
  links?: LinkWrite[];
  evidence?: { key: string; value: EvidenceReceipt }[];
  memory?: MemoryWrite[];
  blocks?: BlockWrite[];
  heads?: HeadWrite[];
  result?: unknown;
} {
  const changes: { key: string; value: RecordValue }[] = [];
  const comments: CommentWrite[] = [];
  if (frame.operation === "issue.reopen") {
    const event = frame.events[0];
    if (!isObject(event) || frame.outcome?.status !== "ok") throw refuse();
    const { key, prefix, expectRevision, reason, lastChangedAt } = event;
    const actor = validateActor(event.actor);
    if (
      typeof key !== "string" ||
      !recordNumber(key) ||
      typeof prefix !== "string" ||
      !isNat(expectRevision) ||
      !actor.ok ||
      typeof reason !== "string" ||
      !reason.trim() ||
      reason !== reason.trim() ||
      [...reason].length > 65536 ||
      typeof lastChangedAt !== "string"
    )
      throw refuse();
    const prior = read(key),
      current = load("record", key);
    if (
      !prior ||
      prior.revision !== expectRevision ||
      !("updatedAt" in prior) ||
      prior.updatedAt !== lastChangedAt ||
      !isObject(current) ||
      current.status !== "closed"
    )
      throw refuse();
    const closer =
      event.closedBy === undefined
        ? undefined
        : validators.validateLeaseHolder(event.closedBy);
    if (closer && !closer.ok) throw refuse();
    const effect = reopenEffect(
      {
        key,
        prefix,
        expectRevision,
        reason,
        lastChangedAt,
        actor: actor.value,
        ...closeHistory(current, closer?.value),
      },
      current,
      frame.time,
      load,
    );
    if (
      canonicalJson(frame.events) !== canonicalJson(effect.events) ||
      canonicalJson(frame.changes) !== canonicalJson(effect.changes) ||
      !resultMatches(frame.outcome, effect.result)
    )
      throw refuse();
    return { floor, ...effect };
  }
  if (frame.operation === "issue.apply") {
    if (!frame.outcome) throw refuse();
    if (frame.outcome.status !== "ok") {
      if (frame.changes !== undefined || frame.events.length) throw refuse();
      return { floor, changes, comments };
    }
    const effect = applyEffect(frame.events, frame.time, floor, read, refuse);
    if (
      !frame.changes ||
      canonicalJson(frame.changes) !== canonicalJson(effect.changes)
    )
      throw refuse();
    if (resultMatches(frame.outcome, effect.result))
      return { ...effect, comments };
    if (!("sequence" in frame) || !isNat(frame.sequence)) throw refuse();
    const result = { ...effect.result, head: frame.sequence };
    if (!resultMatches(frame.outcome, result)) throw refuse();
    return { ...effect, result, comments };
  }
  const create = frame.operation === "issue.create";
  const dep = frame.operation === "issue.dep";
  const update = dep || frame.operation === "issue.update";
  if (frame.operation === "issue.comment") {
    if (frame.outcome?.status !== "ok") {
      if (frame.changes !== undefined || frame.events.length !== 0)
        throw refuse();
      return { floor, changes, comments, result: undefined };
    }
    if (
      !frame.outcome ||
      frame.changes !== undefined ||
      frame.events.length !== 1
    )
      throw refuse();
    const [written] = frame.events;
    if (!isObject(written)) throw refuse();
    const keys = Object.keys(written).sort().join();
    if (
      keys !== "actor,body,key,prefix" &&
      keys !== "actor,body,generation,key,prefix"
    )
      throw refuse();
    const { actor, body, key, prefix } = written;
    const match =
      typeof key === "string"
        ? /^comment:work-([1-9]\d*):([1-9]\d*)$/.exec(key)
        : null;
    if (match === null) throw refuse();
    const number = Number(match[1]);
    const next = Number(match[2]);
    const id = `work-${number}`;
    if (
      !isNat(number) ||
      !isNat(next) ||
      typeof prefix !== "string" ||
      typeof body !== "string" ||
      [...body].length === 0 ||
      [...body].length > 65_536
    )
      throw refuse();
    try {
      configured(prefix);
    } catch {
      throw refuse();
    }
    const checkedActor = validateActor(actor);
    if (!checkedActor.ok) throw refuse();
    const floorKey = `c${number}`;
    const storedFloor = load("comment", floorKey);
    let commentFloor = 0;
    if (storedFloor !== undefined) {
      if (
        !isObject(storedFloor) ||
        !isNat(storedFloor.floor) ||
        keysOfCommentFloor(storedFloor) !== "floor"
      )
        throw refuse();
      commentFloor = storedFloor.floor;
    }
    if (
      next !== commentFloor + 1 ||
      load("comment", `c${number}.${next}`) !== undefined
    )
      throw refuse();
    const issue = load("record", `r${number}`);
    if (!isObject(issue)) throw refuse();
    const effect = commentEffect({
      id,
      body,
      actor: checkedActor.value,
      floor: commentFloor,
      generation:
        "generation" in written
          ? commentGeneration(load("lease", `issue:${id}`), frame.time)
          : undefined,
      time: frame.time,
      prefix,
    });
    if (
      canonicalJson(frame.events) !== canonicalJson(effect.events) ||
      !resultMatches(frame.outcome, effect.result)
    )
      throw refuse();
    return { floor, changes, comments: effect.writes, result: effect.result };
  }

  if (frame.operation === "issue.link") {
    if (frame.outcome?.status !== "ok") {
      if (frame.changes !== undefined || frame.events.length !== 0)
        throw refuse();
      return { floor, changes, comments, result: undefined };
    }
    if (
      !frame.outcome ||
      frame.changes !== undefined ||
      frame.events.length !== 1
    )
      throw refuse();
    const [written] = frame.events;
    if (!isObject(written)) throw refuse();
    if (Object.keys(written).sort().join() !== "actor,key,prefix,relation,url")
      throw refuse();
    const { actor, key, prefix, relation, url } = written;
    const match =
      typeof key === "string"
        ? /^link:work-([1-9]\d*):([1-9]\d*)$/.exec(key)
        : null;
    if (match === null) throw refuse();
    const number = Number(match[1]);
    const next = Number(match[2]);
    const id = `work-${number}`;
    if (
      !isNat(number) ||
      !isNat(next) ||
      typeof prefix !== "string" ||
      typeof relation !== "string" ||
      !/^[a-z][a-z0-9-]{0,49}$/.test(relation) ||
      typeof url !== "string" ||
      [...url].length === 0 ||
      [...url].length > 2000 ||
      !/^https?:\/\/[^\s/]+(?:\/[^\s]*)?$/.test(url)
    )
      throw refuse();
    try {
      configured(prefix);
    } catch {
      throw refuse();
    }
    const checkedActor = validateActor(actor);
    if (!checkedActor.ok) throw refuse();
    const floorKey = `l${number}`;
    const storedFloor = load("link", floorKey);
    let linkFloor = 0;
    if (storedFloor !== undefined) {
      if (
        !isObject(storedFloor) ||
        !isNat(storedFloor.floor) ||
        keysOfCommentFloor(storedFloor) !== "floor"
      )
        throw refuse();
      linkFloor = storedFloor.floor;
    }
    if (
      next !== linkFloor + 1 ||
      load("link", `l${number}.${next}`) !== undefined
    )
      throw refuse();
    const issue = load("record", `r${number}`);
    if (!isObject(issue)) throw refuse();
    const effect = linkEffect({
      id,
      relation,
      url,
      actor: checkedActor.value,
      floor: linkFloor,
      time: frame.time,
      prefix,
    });
    if (
      canonicalJson(frame.events) !== canonicalJson(effect.events) ||
      !resultMatches(frame.outcome, effect.result) ||
      !validators.validateStateRecord(effect.result).ok
    )
      throw refuse();
    return {
      floor,
      changes,
      comments,
      links: effect.writes,
      result: effect.result,
    };
  }

  if (
    frame.operation === "memory.add" ||
    frame.operation === "decision.propose"
  ) {
    if (frame.outcome?.status !== "ok") {
      if (frame.changes !== undefined || frame.events.length !== 0)
        throw refuse();
      return { floor, changes, comments, result: undefined };
    }
    if (
      !frame.outcome ||
      frame.changes !== undefined ||
      frame.events.length !== 1
    )
      throw refuse();
    const [written] = frame.events;
    if (!isObject(written)) throw refuse();
    const isNote = frame.operation === "memory.add";
    const parsed = isNote
      ? noteEvent(written, frame.time)
      : decisionEvent(written);
    if (parsed === undefined) throw refuse();
    const floorKey = isNote ? "notes" : "decisions";
    const storedFloor = load("memory", floorKey);
    let current = 0;
    if (storedFloor !== undefined) {
      if (
        !isObject(storedFloor) ||
        Object.keys(storedFloor).sort().join() !== "floor" ||
        !isNat(storedFloor.floor)
      )
        throw refuse();
      current = storedFloor.floor;
    }
    if (
      parsed.number !== current + 1 ||
      load("memory", parsed.slotKey) !== undefined
    )
      throw refuse();
    const effect =
      parsed.kind === "note"
        ? noteEffect({
            ...parsed.fields,
            number: parsed.number,
            time: frame.time,
          })
        : decisionEffect({
            ...parsed.fields,
            number: parsed.number,
            time: frame.time,
          });
    const noteMatches = () => {
      if (parsed.kind !== "note" || !frame.outcome) return false;
      const entries = Array.from({ length: parsed.number - 1 }, (_, i) => {
        const number = i + 1;
        const key = `note-${number}`;
        const value = load("memory", key);
        if (!isObject(value)) throw refuse();
        return {
          entry: { number, key },
          note: value as unknown as NoteValue,
        };
      });
      const { similar } = sharedNoteMatches(entries, parsed.fields);
      return resultMatches(frame.outcome, {
        ...effect.result,
        ...(similar.length ? { similar } : {}),
      });
    };
    if (
      canonicalJson(frame.events) !== canonicalJson(effect.events) ||
      (!resultMatches(frame.outcome, effect.result) && !noteMatches())
    )
      throw refuse();
    return {
      floor,
      changes,
      comments,
      memory: effect.writes,
      result: effect.result,
    };
  }

  if (frame.operation === "memory.propose-forget") {
    if (frame.outcome?.status !== "ok") {
      if (frame.changes !== undefined || frame.events.length !== 0)
        throw refuse();
      return { floor, changes, comments, result: undefined };
    }
    if (
      !frame.outcome ||
      frame.changes !== undefined ||
      frame.events.length !== 1
    )
      throw refuse();
    const [written] = frame.events;
    if (!isObject(written)) throw refuse();
    const parsed = forgetEvent(written);
    if (parsed === undefined) throw refuse();
    const existing = load("memory", parsed.id);
    if (existing !== undefined && !memorySlotValid(parsed.id, existing))
      throw refuse();
    const effect = forgetEffect({
      ...parsed,
      time: frame.time,
      existing: existing as NoteValue | undefined,
    });
    if (
      canonicalJson(frame.events) !== canonicalJson(effect.events) ||
      !resultMatches(frame.outcome, effect.result)
    )
      throw refuse();
    return {
      floor,
      changes,
      comments,
      memory: effect.writes,
      result: effect.result,
    };
  }

  if (frame.operation === "cloud.block-register") {
    if (frame.outcome?.status !== "ok") {
      if (frame.changes !== undefined || frame.events.length !== 0)
        throw refuse();
      return { floor, changes, comments, result: undefined };
    }
    if (!frame.outcome || frame.changes !== undefined) throw refuse();
    if (frame.events.length !== 1) throw refuse();
    const [written] = frame.events;
    if (!isObject(written)) throw refuse();
    if (Object.keys(written).sort().join() === "key") {
      if (typeof written.key !== "string") throw refuse();
      const slot = load("block", written.key);
      if (
        slot === undefined ||
        !isObject(slot) ||
        !blockSlotValid(written.key, slot)
      )
        throw refuse();
      const expected = blockResult(slot as unknown as BlockValue, "exists");
      if (!resultMatches(frame.outcome, expected)) throw refuse();
      if (
        frame.outcome.result !== undefined &&
        canonicalJson(frame.outcome.result) !== canonicalJson(expected)
      )
        throw refuse();
      return { floor, changes, comments, result: expected };
    }
    const parsed = blockEvent(written);
    if (parsed === undefined) throw refuse();
    if (
      load(
        "block",
        blockSlotKey(parsed.manifest.id, parsed.manifest.version),
      ) !== undefined
    )
      throw refuse();
    const effect = blockEffect(parsed.manifest, frame.time);
    if (
      canonicalJson(frame.events) !== canonicalJson(effect.events) ||
      !resultMatches(frame.outcome, effect.result)
    )
      throw refuse();
    return {
      floor,
      changes,
      comments,
      blocks: effect.writes,
      result: effect.result,
    };
  }

  if (frame.operation === "cloud.head-write") {
    if (frame.outcome?.status !== "ok") {
      if (frame.changes !== undefined || frame.events.length !== 0)
        throw refuse();
      return { floor, changes, comments, result: undefined };
    }
    if (
      !frame.outcome ||
      frame.changes !== undefined ||
      frame.events.length !== 1
    )
      throw refuse();
    const [written] = frame.events;
    if (!isObject(written)) throw refuse();
    const parsed = headEvent(written);
    if (parsed === undefined || read(`r${parsed.number}`) === undefined)
      throw refuse();
    try {
      configured(parsed.prefix);
    } catch {
      throw refuse();
    }
    const key = headSlotKey(parsed.number);
    const existing = load("issuehead", key);
    if (existing !== undefined && !headSlotValid(key, existing)) throw refuse();
    if (revisionOf(existing as HeadValue | undefined) !== parsed.expectRevision)
      throw refuse();
    let effect: ReturnType<typeof headEffect>;
    try {
      effect = headEffect({
        ...parsed,
        lease: load("lease", `issue:work-${parsed.number}`) as
          LeaseRecord | undefined,
        time: frame.time,
        existing: existing as HeadValue | undefined,
      });
    } catch {
      throw refuse();
    }
    if (
      canonicalJson(frame.events) !== canonicalJson(effect.events) ||
      !resultMatches(frame.outcome, effect.result)
    )
      throw refuse();
    return {
      floor,
      changes,
      comments,
      heads: effect.writes,
      result: effect.result,
    };
  }

  if (frame.operation === "issue.close" && frame.outcome?.status === "ok") {
    if (frame.events.length !== 1) throw refuse();
    const event = frame.events[0];
    if (!isObject(event)) throw refuse();
    const keys = Object.keys(event).sort().join();
    const plain =
      keys === "key,prefix,revision,withoutReceipt" ||
      keys === "key,prefix,reason,revision,withoutReceipt";
    const receipted =
      keys === "key,prefix,receipt,revision" ||
      keys === "key,prefix,reason,receipt,revision";
    if (!plain && !receipted) throw refuse();
    if (plain && frame.evidence !== undefined) throw refuse();
    const { key, prefix, revision, withoutReceipt, receipt, reason } = event;
    if (
      typeof key !== "string" ||
      !recordNumber(key) ||
      typeof prefix !== "string" ||
      !isNat(revision) ||
      (plain &&
        (typeof withoutReceipt !== "string" ||
          [...withoutReceipt].length > 2000 ||
          !/\S/.test(withoutReceipt))) ||
      (receipted && (typeof receipt !== "string" || receipt.length > 200)) ||
      (reason !== undefined &&
        (typeof reason !== "string" || [...reason].length > 2000))
    )
      throw refuse();
    try {
      configured(prefix);
    } catch {
      throw refuse();
    }
    const prior = read(key);
    if (!prior || "deleted" in prior || prior.revision !== revision - 1)
      throw refuse();
    const id = `work-${key.slice(1)}`;
    const current = "value" in prior ? prior.value : load("record", key);
    if (!isObject(current)) throw refuse();
    let decoded: EvidenceReceipt | undefined;
    if (receipted) {
      if (!isObject(frame.evidence) || typeof receipt !== "string")
        throw refuse();
      try {
        decoded = decodeEvidence(canonicalJson(frame.evidence));
      } catch {
        throw refuse();
      }
      const binding = decoded.candidate.binding;
      if (
        !evidenceEligible(decoded) ||
        decoded.id !== receipt ||
        decoded.id !== evidenceReceiptId(prefix, id, frame.outcome.id) ||
        binding.issueId !== id
      )
        throw refuse();
      const number = key.slice(1);
      const floorSlot = load("link", `l${number}`);
      let newest: { key: string; revision: number; value: unknown } | undefined;
      if (isObject(floorSlot) && isNat(floorSlot.floor))
        for (let n = floorSlot.floor; n >= 1; n--) {
          const slot = load("link", `l${number}.${n}`);
          if (isObject(slot) && slot.relation === "delivers") {
            newest = { key: `link:${id}:${n}`, revision: 1, value: slot };
            break;
          }
        }
      if (
        newest === undefined ||
        binding.linkKey !== newest.key ||
        binding.linkRevision !== newest.revision ||
        !deliveryMatches(newest, decoded.repository, binding.prNumber)
      )
        throw refuse();
    }
    let effect: ReturnType<typeof closeEffect>;
    try {
      effect = closeEffect(
        {
          key,
          prefix,
          revision,
          ...(typeof withoutReceipt === "string" ? { withoutReceipt } : {}),
          ...(typeof receipt === "string" ? { receipt } : {}),
          ...(typeof reason === "string" ? { reason } : {}),
        },
        current,
        frame.time,
        load("lease", `issue:${id}`),
      );
    } catch {
      throw refuse();
    }
    if (
      canonicalJson(frame.events) !== canonicalJson(effect.events) ||
      canonicalJson(frame.changes) !== canonicalJson(effect.changes) ||
      !resultMatches(frame.outcome, effect.result) ||
      !trackerValid(effect.result)
    )
      throw refuse();
    return {
      floor,
      changes: effect.changes,
      comments,
      ...(decoded === undefined
        ? {}
        : { evidence: [{ key: id, value: decoded }] }),
      result: effect.result,
    };
  }
  if (frame.operation === "issue.close") {
    if (
      frame.changes !== undefined ||
      frame.events.length !== 0 ||
      frame.evidence !== undefined
    )
      throw refuse();
    return { floor, changes, comments, result: undefined };
  }
  if (update && frame.outcome?.status === "ok") {
    const event = frame.events[0];
    if (!isObject(event)) throw refuse();
    const { key, prefix, patch, expectRevision } = event;
    if (
      typeof key !== "string" ||
      !recordNumber(key) ||
      typeof prefix !== "string" ||
      !isObject(patch) ||
      !isNat(event.revision)
    )
      throw refuse();
    const prior = read(key);
    if (!prior || "deleted" in prior || prior.revision !== expectRevision)
      throw refuse();
    const id = `work-${key.slice(1)}`;
    const current = "value" in prior ? prior.value : load("record", key);
    if (!isObject(current)) throw refuse();
    try {
      if (!isNat(expectRevision)) throw refuse();
      const lease = load("lease", `issue:${id}`);
      const effect = dep
        ? depEffect(
            { key, prefix, expectRevision, patch },
            current,
            frame.time,
            lease,
            load,
          )
        : updateEffect(
            {
              key,
              prefix,
              expectRevision,
              patch: checkedUpdatePatch(patch, id, expectRevision),
            },
            current,
            frame.time,
            lease,
          );
      const written = canonicalJson(frame.changes);
      const legacy = effect.changes.map(unstamped);
      const changes =
        written === canonicalJson(effect.changes)
          ? effect.changes
          : written === canonicalJson(legacy)
            ? legacy
            : undefined;
      if (
        canonicalJson(frame.events) !== canonicalJson(effect.events) ||
        changes === undefined ||
        !resultMatches(frame.outcome, effect.result) ||
        !trackerValid(effect.result)
      )
        throw refuse();
      return { floor, changes, comments, result: effect.result };
    } catch {
      throw refuse();
    }
  }
  const put =
    (create && frame.outcome?.status === "ok") ||
    frame.operation === "fixture.put";
  if (!put && frame.operation !== "fixture.delete") {
    if (
      frame.changes !== undefined ||
      ((create || update) && frame.events.length !== 0) ||
      (!["fixture.fill", "fixture.note"].includes(frame.operation) &&
        !frame.outcome)
    )
      throw refuse();
    return { floor, changes, comments, result: undefined };
  }
  if (frame.events.length === 0 || (create && frame.events.length !== 1))
    throw refuse();
  const keys = put ? "key,revision,value" : "key,revision";
  const seen = new Set<string>();
  let result: unknown;
  for (const input of frame.events) {
    if (!isObject(input)) throw refuse();
    const { key, revision, value } = input;
    if (
      typeof key !== "string" ||
      !isNat(revision) ||
      Object.keys(input).sort().join() !== keys
    )
      throw refuse();
    const number = recordNumber(key);
    const prior = read(key);
    const shown = create ? createdResult(frame, number, value) : undefined;
    if (
      !number ||
      (create && (prior || number !== floor + 1 || revision !== 1 || !shown)) ||
      seen.has(key) ||
      (prior && "deleted" in prior) ||
      revision <= (prior?.revision ?? 0)
    )
      throw refuse();
    result = shown;
    if (!prior) {
      if (!put || number <= floor) throw refuse();
      floor = number;
    }
    seen.add(key);
    changes.push({
      key,
      value: put ? { revision, value } : { revision, deleted: true },
    });
  }
  let verified = changes;
  if (canonicalJson(frame.changes) !== canonicalJson(changes)) {
    if (!create) throw refuse();
    let timed: Change[];
    try {
      const updatedAt = new Date(frame.time).toJSON();
      timed = changes.map((change) => stamped(change, updatedAt));
    } catch {
      throw refuse();
    }
    if (canonicalJson(frame.changes) !== canonicalJson(timed)) throw refuse();
    verified = timed;
  }
  return { floor, changes: verified, comments, result };
}
