import {
  canonicalJson,
  digestValue,
  isObject,
} from "../../src/core/config/pointer.ts";
import type { Actor } from "../../src/generated/types.ts";
import { validateActor } from "../../src/generated/validators.ts";
import { shownId, shownItem } from "./issue-read.ts";
import { checkedUpdateInput } from "./issue-update.ts";
import { isNat, trackerValid } from "./v3-authority.ts";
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

function created(frame: Frame, number: number, input: unknown) {
  if (!isObject(input) || !frame.outcome) return undefined;
  const { id, prefix, ...item } = input as Record<string, string>;
  const updatedAt = new Date(frame.time).toJSON();
  try {
    const shown = {
      ...item,
      id: `${prefix}-${number}`,
      revision: 1,
      updatedAt,
    };
    return id === `work-${number}` &&
      item.createdAt === updatedAt &&
      resultMatches(frame.outcome, shown) &&
      trackerValid(shown)
      ? shown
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

export function commentEffect({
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
}): {
  events: Record<string, unknown>[];
  writes: CommentWrite[];
  result: { id: string; commentId: string };
} {
  const number = Number(id.slice(5));
  const next = floor + 1;
  const updatedAt = new Date(time).toJSON();
  const commentKey = `comment:${id}:${next}`;
  const floorKey = `allocation:comment:${id}:`;
  const data = { id, body };
  const floorData = { prefix: `comment:${id}:`, number: next };
  const value = { id, body, updatedAt, updatedBy: actor };
  return {
    events: [
      {
        type: "forge/work:record.updated@1",
        namespace: "forge/work",
        key: commentKey,
        revision: 1,
        at: updatedAt,
        actor,
        data,
      },
      {
        type: "forge/work:record.updated@1",
        namespace: "forge/work",
        key: floorKey,
        revision: next,
        at: updatedAt,
        actor,
        data: floorData,
      },
    ],
    writes: [
      { key: `c${number}.${next}`, value },
      { key: `c${number}`, value: { floor: next } },
    ],
    result: { id: shownId(id, prefix), commentId: commentKey },
  };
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

const keysOfCommentFloor = (value: Record<string, unknown>) =>
  Object.keys(value).sort().join();

export const resultMatches = (
  { result, resultDigest }: NonNullable<Frame["outcome"]>,
  expected: unknown,
) => (resultDigest ?? digestValue(result)) === digestValue(expected);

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
  result?: unknown;
} {
  const changes: { key: string; value: RecordValue }[] = [];
  const comments: CommentWrite[] = [];
  const create = frame.operation === "issue.create";
  const update = frame.operation === "issue.update";
  if (frame.operation === "issue.comment") {
    if (frame.outcome?.status !== "ok") {
      if (frame.changes !== undefined || frame.events.length !== 0)
        throw refuse();
      return { floor, changes, comments, result: undefined };
    }
    if (
      !frame.outcome ||
      frame.changes !== undefined ||
      frame.events.length !== 2
    )
      throw refuse();
    const [written] = frame.events;
    if (!isObject(written) || !isObject(frame.events[1])) throw refuse();
    const match =
      typeof written.key === "string"
        ? /^comment:work-([1-9]\d*):([1-9]\d*)$/.exec(written.key)
        : null;
    const data = isObject(written.data) ? written.data : undefined;
    if (match === null || data === undefined) throw refuse();
    const number = Number(match[1]);
    const next = Number(match[2]);
    const id = `work-${number}`;
    if (
      !isNat(number) ||
      !isNat(next) ||
      data.id !== id ||
      typeof data.body !== "string" ||
      [...data.body].length === 0 ||
      [...data.body].length > 65_536
    )
      throw refuse();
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
    const prefix = typeof issue.prefix === "string" ? issue.prefix : "work";
    const actor = written.actor as Actor;
    if (!validateActor(actor).ok) throw refuse();
    const effect = commentEffect({
      id,
      body: data.body,
      actor,
      floor: commentFloor,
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
      const {
        id: _id,
        expectRevision: expected,
        ...fields
      } = checkedUpdateInput({ ...patch, id, expectRevision });
      const effect = updateEffect(
        { key, prefix, expectRevision: expected, patch: fields },
        current,
        frame.time,
        load("lease", `issue:${id}`),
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
      (frame.operation !== "fixture.note" && !frame.outcome)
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
    const shown = create ? created(frame, number, value) : undefined;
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
