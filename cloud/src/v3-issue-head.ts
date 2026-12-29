import { ForgeFailure } from "../../src/contract/failure.ts";
import { decideLease } from "../../src/contract/lease.ts";
import { isObject } from "../../src/core/config/pointer.ts";
import type { Actor, LeaseRecord, Session } from "../../src/generated/types.ts";
import {
  validateActor,
  validateLeaseHolder,
} from "../../src/generated/validators.ts";
import { shownId } from "./issue-read.ts";

export interface RevisionPointer {
  readonly kind: string;
  readonly key: string;
  readonly revision: number;
}

export const NO_REVISION = 0;

export function revisionOf(
  value: { readonly revision?: unknown } | undefined,
): number {
  return value === undefined ? NO_REVISION : Number(value.revision);
}

export function assertExpectedRevision(
  pointer: RevisionPointer,
  expectRevision: number,
  current: unknown,
): void {
  if (pointer.revision === expectRevision) return;
  throw new ForgeFailure({
    code: "REVISION_CONFLICT",
    message: `${pointer.kind} changed since the expected revision; read observed.current, merge, and retry with observed.revision`,
    retry: "never",
    observed: {
      kind: pointer.kind,
      key: pointer.key,
      revision: pointer.revision,
      ...(current === undefined ? {} : { current }),
    },
  });
}

export interface HeadFields {
  readonly current: string;
  readonly why?: string;
  readonly next?: string;
  readonly evidence?: readonly string[];
  readonly fails?: readonly string[];
  readonly unclear?: readonly string[];
}

export interface HeadWriter {
  readonly actor: Actor;
  readonly session?: Pick<Session, "id" | "device">;
}

interface HeadAttribution {
  readonly writtenBy?: HeadWriter;
  readonly leaseGeneration?: number;
  readonly supersedes?: {
    readonly holder: HeadWriter;
    readonly generation: number;
  };
}

export interface HeadValue extends HeadFields, HeadAttribution {
  readonly id: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type HeadWrite = { readonly key: string; readonly value: HeadValue };
export type HeadSlot = HeadValue;

export const HEAD_KIND = "Issue HEAD";
export const HEAD_LIST_MAX = 8;
const CURRENT_MAX = 1000;
const WHY_MAX = 1000;
const NEXT_MAX = 500;
const ITEM_MAX = 300;
const FIELD_KEYS = ["current", "why", "next", "evidence", "fails", "unclear"];
const META_KEYS = [
  "id",
  "revision",
  "createdAt",
  "updatedAt",
  "writtenBy",
  "leaseGeneration",
  "supersedes",
];

const nat = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const text = (value: unknown, max: number): value is string =>
  typeof value === "string" &&
  [...value].length >= 1 &&
  [...value].length <= max;

const stamp = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 40 &&
  !Number.isNaN(Date.parse(value));

const positive = (value: unknown): value is number => nat(value) && value >= 1;

const keysWithin = (value: Record<string, unknown>, allowed: string[]) =>
  Object.keys(value).every((key) => allowed.includes(key));

function list(value: unknown): string[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > HEAD_LIST_MAX) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (!text(item, ITEM_MAX)) return undefined;
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

export function headWriter(
  actor: Actor,
  session: Session | undefined,
): HeadWriter {
  return {
    actor,
    ...(session === undefined
      ? {}
      : {
          session: {
            id: session.id,
            ...(session.device === undefined ? {} : { device: session.device }),
          },
        }),
  };
}

function writerValid(value: unknown): value is HeadWriter {
  if (!isObject(value) || !keysWithin(value, ["actor", "session"]))
    return false;
  if (value.session === undefined) return validateActor(value.actor).ok;
  return (
    isObject(value.session) &&
    keysWithin(value.session, ["id", "device"]) &&
    validateLeaseHolder(value).ok
  );
}

function attributionValid(value: Record<string, unknown>): boolean {
  const { writtenBy, leaseGeneration, supersedes } = value;
  if (writtenBy === undefined)
    return leaseGeneration === undefined && supersedes === undefined;
  if (!writerValid(writtenBy)) return false;
  if (leaseGeneration !== undefined)
    return positive(leaseGeneration) && supersedes === undefined;
  return (
    supersedes === undefined ||
    (isObject(supersedes) &&
      keysWithin(supersedes, ["holder", "generation"]) &&
      writerValid(supersedes.holder) &&
      positive(supersedes.generation))
  );
}

function attribution({
  number,
  writtenBy,
  leaseGeneration,
  lease,
  time,
}: {
  readonly number: string;
  readonly writtenBy: HeadWriter | undefined;
  readonly leaseGeneration: number | undefined;
  readonly lease: LeaseRecord | undefined;
  readonly time: number;
}): HeadAttribution {
  if (writtenBy === undefined) return {};
  const { actor, session } = writtenBy;
  if (leaseGeneration !== undefined) {
    if (session === undefined)
      throw new ForgeFailure({
        code: "CONTEXT_MISSING",
        message: "leaseGeneration needs the session that holds the claim",
        missing: ["session"],
        retry: "never",
      });
    const decision = decideLease(lease, {
      mode: "held",
      subject: `issue:work-${number}`,
      holder: { actor, session },
      generation: leaseGeneration,
      nowMs: time,
    });
    if (!decision.ok) throw new ForgeFailure(decision.error);
    return { writtenBy, leaseGeneration };
  }
  if (
    lease === undefined ||
    lease.releasedAt !== undefined ||
    Date.parse(lease.expiresAt) <= time
  )
    return { writtenBy };
  return {
    writtenBy,
    supersedes: {
      holder: headWriter(lease.holder.actor, lease.holder.session),
      generation: lease.generation,
    },
  };
}

export const headSlotKey = (number: string | number): string => `h${number}`;

export function validateHeadFields(
  input: Record<string, unknown>,
): HeadFields | undefined {
  if (!keysWithin(input, FIELD_KEYS)) return undefined;
  if (!text(input.current, CURRENT_MAX)) return undefined;
  if (input.why !== undefined && !text(input.why, WHY_MAX)) return undefined;
  if (input.next !== undefined && !text(input.next, NEXT_MAX)) return undefined;
  const evidence = list(input.evidence);
  const fails = list(input.fails);
  const unclear = list(input.unclear);
  if (evidence === undefined || fails === undefined || unclear === undefined)
    return undefined;
  return {
    current: input.current,
    ...(input.why === undefined ? {} : { why: input.why }),
    ...(input.next === undefined ? {} : { next: input.next }),
    ...(evidence.length === 0 ? {} : { evidence }),
    ...(fails.length === 0 ? {} : { fails }),
    ...(unclear.length === 0 ? {} : { unclear }),
  };
}

export interface HeadInput {
  readonly id: string;
  readonly expectRevision: number;
  readonly leaseGeneration: number | undefined;
  readonly fields: HeadFields;
}

export function validateHeadInput(input: unknown): HeadInput | undefined {
  if (!isObject(input)) return undefined;
  const { id, expectRevision, leaseGeneration, ...rest } = input;
  if (typeof id !== "string" || id.length === 0 || id.length > 200)
    return undefined;
  if (!nat(expectRevision)) return undefined;
  if (leaseGeneration !== undefined && !positive(leaseGeneration))
    return undefined;
  const fields = validateHeadFields(rest);
  return fields === undefined
    ? undefined
    : { id, expectRevision, leaseGeneration, fields };
}

export function headEffect({
  number,
  prefix,
  expectRevision,
  fields,
  writtenBy,
  leaseGeneration,
  lease,
  time,
  existing,
}: {
  readonly number: string;
  readonly prefix: string;
  readonly expectRevision: number;
  readonly fields: HeadFields;
  readonly writtenBy: HeadWriter | undefined;
  readonly leaseGeneration: number | undefined;
  readonly lease: LeaseRecord | undefined;
  readonly time: number;
  readonly existing: HeadValue | undefined;
}) {
  const at = new Date(time).toJSON();
  const id = `work-${number}`;
  const key = headSlotKey(number);
  const attributed = attribution({
    number,
    writtenBy,
    leaseGeneration,
    lease,
    time,
  });
  const value: HeadValue = {
    id,
    revision: expectRevision + 1,
    ...fields,
    ...attributed,
    createdAt: existing?.createdAt ?? at,
    updatedAt: at,
  };
  return {
    events: [
      {
        key: `head:${number}`,
        id,
        prefix,
        expectRevision,
        ...fields,
        ...attributed,
      },
    ],
    writes: [{ key, value }] satisfies HeadWrite[],
    result: { ...value, id: shownId(id, prefix) },
  };
}

export function headEvent(event: Record<string, unknown>):
  | {
      readonly number: string;
      readonly prefix: string;
      readonly expectRevision: number;
      readonly fields: HeadFields;
      readonly writtenBy: HeadWriter | undefined;
      readonly leaseGeneration: number | undefined;
    }
  | undefined {
  const match =
    typeof event.key === "string" ? /^head:([1-9]\d*)$/.exec(event.key) : null;
  if (match === null) return undefined;
  const number = match[1]!;
  if (
    event.id !== `work-${number}` ||
    typeof event.prefix !== "string" ||
    !nat(event.expectRevision) ||
    !attributionValid(event)
  )
    return undefined;
  const {
    key: _key,
    id: _id,
    prefix,
    expectRevision,
    writtenBy,
    leaseGeneration,
    supersedes: _supersedes,
    ...rest
  } = event;
  const fields = validateHeadFields(rest);
  return fields === undefined
    ? undefined
    : {
        number,
        prefix: String(prefix),
        expectRevision: Number(expectRevision),
        fields,
        writtenBy: writtenBy as HeadWriter | undefined,
        leaseGeneration: leaseGeneration as number | undefined,
      };
}

export function headSlotValid(key: string, value: unknown): boolean {
  const match = /^h([1-9]\d*)$/.exec(key);
  if (match === null || !isObject(value)) return false;
  if (value.id !== `work-${match[1]}`) return false;
  if (!positive(value.revision) || !attributionValid(value)) return false;
  if (!stamp(value.createdAt) || !stamp(value.updatedAt)) return false;
  const rest = Object.fromEntries(
    Object.entries(value).filter(([field]) => !META_KEYS.includes(field)),
  );
  return validateHeadFields(rest) !== undefined;
}

export function headOutcomeValid(result: unknown): boolean {
  if (!isObject(result)) return false;
  const match = /^(.+)-([1-9]\d*)$/.exec(String(result.id));
  return (
    match !== null &&
    headSlotValid(headSlotKey(match[2]!), { ...result, id: `work-${match[2]}` })
  );
}
