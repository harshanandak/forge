import { ForgeFailure } from "../../src/contract/failure.ts";
import { isObject } from "../../src/core/config/pointer.ts";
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

export interface HeadValue extends HeadFields {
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
const META_KEYS = ["id", "revision", "createdAt", "updatedAt"];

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
  readonly fields: HeadFields;
}

export function validateHeadInput(input: unknown): HeadInput | undefined {
  if (!isObject(input)) return undefined;
  const { id, expectRevision, ...rest } = input;
  if (typeof id !== "string" || id.length === 0 || id.length > 200)
    return undefined;
  if (!nat(expectRevision)) return undefined;
  const fields = validateHeadFields(rest);
  return fields === undefined ? undefined : { id, expectRevision, fields };
}

export function headEffect({
  number,
  prefix,
  expectRevision,
  fields,
  time,
  existing,
}: {
  readonly number: string;
  readonly prefix: string;
  readonly expectRevision: number;
  readonly fields: HeadFields;
  readonly time: number;
  readonly existing: HeadValue | undefined;
}) {
  const at = new Date(time).toJSON();
  const id = `work-${number}`;
  const key = headSlotKey(number);
  const value: HeadValue = {
    id,
    revision: expectRevision + 1,
    ...fields,
    createdAt: existing?.createdAt ?? at,
    updatedAt: at,
  };
  return {
    events: [{ key: `head:${number}`, id, prefix, expectRevision, ...fields }],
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
    }
  | undefined {
  const match =
    typeof event.key === "string" ? /^head:([1-9]\d*)$/.exec(event.key) : null;
  if (match === null) return undefined;
  const number = match[1]!;
  if (
    event.id !== `work-${number}` ||
    typeof event.prefix !== "string" ||
    !nat(event.expectRevision)
  )
    return undefined;
  const { key: _key, id: _id, prefix, expectRevision, ...rest } = event;
  const fields = validateHeadFields(rest);
  return fields === undefined
    ? undefined
    : {
        number,
        prefix: String(prefix),
        expectRevision: Number(expectRevision),
        fields,
      };
}

export function headSlotValid(key: string, value: unknown): boolean {
  const match = /^h([1-9]\d*)$/.exec(key);
  if (match === null || !isObject(value)) return false;
  if (value.id !== `work-${match[1]}`) return false;
  if (!nat(value.revision) || value.revision < 1) return false;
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
