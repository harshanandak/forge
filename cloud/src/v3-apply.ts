import {
  issueDigest,
  SYNC_FIELDS,
  syncedIssue,
  syncFieldsDigest,
} from "../../src/blocks/work/v3-issue-digest.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { isObject } from "../../src/core/config/pointer.ts";
import { validateTimestamp } from "../../src/generated/validators.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { prepareReceipt } from "./command-write.ts";
import { configured } from "./issue-read.ts";
import { expiredReplay, RETENTION_MS } from "./issue-receipts.ts";
import { receiptScope, type ReceiptPrincipal } from "./issue-request-id.ts";
import { requestConflict } from "./lease-command.ts";
import { carriesToken } from "./tokens.ts";
import { isNat } from "./v3-authority.ts";
import {
  MAX_APPLY_TOUCHED_BUCKETS,
  touchedBucketCount,
} from "./v3-checkpoint.ts";
import type { TrustedPublisherGrant } from "./v3-publisher.ts";
import { syncEpoch } from "./v3-push.ts";
import { applyEffect, recordNumber } from "./v3-record-transitions.ts";
import type { Seal } from "./v3-seal.ts";
import {
  append,
  fail,
  publishV3,
  readV3Value,
  type V3Image,
  withV3WritePolicy,
} from "./v3-store.ts";

const MAX_EVENTS = 100;

type Event = { key: string; revision: number } & (
  { op: "delete" } | { op: "put"; digest: string; value: SyncValue }
);
type SyncValue = Record<string, unknown> & {
  dependsOn: string[];
  parent?: string;
};
interface Host {
  readonly project: string;
  readonly source: string;
  readonly prefix: string;
  readonly now: number;
  readonly authorize: () => TrustedPublisherGrant;
}

const invalid = () => fail("INPUT_INVALID", "Invalid issue batch");
const conflict = () =>
  fail("INPUT_CONFLICT", "Issue batch conflicts with stored records");
const tooLarge = (events: readonly Event[]) =>
  events.length > 1
    ? fail("BATCH_TOO_LARGE", "Split this issue batch into smaller batches")
    : fail(
        "ISSUE_TOO_LARGE",
        `Issue ${events[0]!.key} is too large for one hosted commit`,
      );
const keysOf = (value: object) => Object.keys(value).sort().join();
const keyOf = (id: string) => `r${id.slice(5)}`;
const isStoredId = (id: string) =>
  id.startsWith("work-") && recordNumber(keyOf(id)) > 0;
const linksOf = ({ dependsOn, parent }: SyncValue) =>
  parent === undefined ? dependsOn : [...dependsOn, parent];

function putValid(event: Record<string, unknown>, prefix: string): boolean {
  const { key, digest, value } = event;
  if (
    keysOf(event) !== "digest,key,op,revision,value" ||
    !isObject(value) ||
    Object.keys(value).some(
      (field) => !(SYNC_FIELDS as readonly string[]).includes(field),
    ) ||
    (value.updatedAt !== undefined && !validateTimestamp(value.updatedAt).ok)
  )
    return false;
  try {
    return (
      syncFieldsDigest(value, prefix) === digest &&
      keyOf(String(value.id)) === key &&
      [value.id as string, ...linksOf(value as SyncValue)].every(isStoredId)
    );
  } catch {
    return false;
  }
}

function eventValid(event: unknown, prefix: string): event is Event {
  return (
    isObject(event) &&
    typeof event.key === "string" &&
    recordNumber(event.key) > 0 &&
    isNat(event.revision) &&
    (event.op === "put"
      ? putValid(event, prefix)
      : event.op === "delete" && keysOf(event) === "key,op,revision")
  );
}

function checkedRequest(input: Record<string, unknown>, prefix: string) {
  const { requestId, epoch, expectedHead, events } = input;
  if (
    keysOf(input) !== "epoch,events,expectedHead,requestId" ||
    typeof requestId !== "string" ||
    !requestId ||
    requestId.length > 128 ||
    carriesToken(requestId) ||
    /fpt_/i.test(requestId) ||
    typeof epoch !== "string" ||
    !isNat(expectedHead) ||
    !Array.isArray(events) ||
    !events.length ||
    events.length > MAX_EVENTS ||
    !events.every((event) => eventValid(event, prefix)) ||
    new Set(events.map(({ key }) => key)).size !== events.length
  )
    throw invalid();
  return { requestId, sent: { epoch, expectedHead, events } };
}

function mergedEvents(
  image: V3Image,
  events: readonly Event[],
  prefix: string,
) {
  const sent = new Map(events.map(({ key, op }) => [key, op]));
  const live = (key: string) => {
    const slot = image.entries.record.get(key);
    return slot !== undefined && !("deleted" in slot);
  };
  return events.map((event) => {
    const { key, op, revision } = event;
    const slot = image.entries.record.get(key);
    if (
      (slot !== undefined && "deleted" in slot) ||
      (op === "delete" && slot === undefined) ||
      revision !== (slot?.revision ?? 0) + 1
    )
      throw conflict();
    if (event.op === "delete") return event;
    for (const linked of linksOf(event.value).map(keyOf))
      if (sent.has(linked) ? sent.get(linked) === "delete" : !live(linked))
        throw conflict();
    const hosted = { ...(image.load("record", key) as object | undefined) };
    for (const field of SYNC_FIELDS) Reflect.deleteProperty(hosted, field);
    const value = syncedIssue({ ...hosted, ...event.value }, prefix);
    return {
      key,
      op,
      prefix,
      revision,
      value,
      digest: issueDigest(value, prefix),
    };
  });
}

export function applyV3(
  db: SqlDatabase,
  seal: Seal,
  image: V3Image,
  input: Record<string, unknown>,
  { project, source, prefix, now, authorize }: Host,
): unknown {
  configured(prefix);
  const { requestId, sent } = checkedRequest(input, prefix);
  const principal: ReceiptPrincipal = [
    "token",
    "publisher",
    `${project}:${source}`,
  ];
  const { requestId: id, fingerprint } = prepareReceipt(
    "command",
    principal,
    requestId,
    { op: "issue.apply", input: sent },
  );
  const result = db.transaction(() => {
    const publisher = authorize();
    const prior = readV3Value(db, image, "outcome", id);
    if (prior !== undefined) {
      const { retryUntil, status } = prior.outcome;
      if (now >= Math.min(retryUntil, prior.time + RETENTION_MS))
        expiredReplay(status !== "ok");
      if (prior.outcome.fingerprint !== fingerprint) throw requestConflict();
      return prior.outcome.result;
    }
    const { epoch, expectedHead, events } = sent;
    if (epoch !== syncEpoch(image.root) || expectedHead !== image.head)
      throw new ForgeFailure({
        code: "STALE_SNAPSHOT",
        message: "Read the inventory again before applying this batch",
        retry: "reconcile_first",
      });
    const merged = mergedEvents(image, events, prefix);
    const touched = touchedBucketCount(
      events.map(({ key }) => key),
      id,
      image.bucketUsage.length,
    );
    if (touched > MAX_APPLY_TOUCHED_BUCKETS) throw tooLarge(events);
    const effect = applyEffect(
      merged,
      now,
      image.recordFloor,
      (key) => image.entries.record.get(key),
      invalid,
      image.head + 1,
    );
    const frame = {
      operation: "issue.apply",
      time: now,
      events: merged,
      changes: effect.changes,
      outcome: {
        id,
        fingerprint,
        scope: { family: "command", ...receiptScope(principal) },
        status: "ok",
        result: effect.result,
        retryUntil: now + RETENTION_MS,
      },
    };
    try {
      withV3WritePolicy({ localSource: project, publisher }, () =>
        append(db, seal, image, [frame]),
      );
    } catch (error) {
      if (
        error instanceof ForgeFailure &&
        error.error.code === "STORAGE_LIMIT_EXCEEDED" &&
        error.error.observed === undefined
      )
        throw tooLarge(events);
      throw error;
    }
    return effect.result;
  });
  publishV3(image);
  return result;
}
