import {
  conflictingNotes,
  countTerms,
  scoreDocuments,
  stem,
  termStatistics,
  terms,
  textMatcher,
  type DocumentTerms,
} from "../../src/contract/note-match.ts";
import { isObject } from "../../src/core/config/pointer.ts";

export type MemoryKind = "note" | "brainstorm";

export interface RejectedAlternative {
  readonly alternative: string;
  readonly reason: string;
}

export interface NoteInput {
  readonly kind: MemoryKind;
  readonly text: string;
  readonly date?: string;
  readonly scope?: string;
  readonly tags: readonly string[];
  readonly links: readonly string[];
  readonly rawTrail?: readonly string[];
}

export interface DecisionInput {
  readonly title: string;
  readonly text: string;
  readonly consequences?: string;
  readonly premises?: readonly string[];
  readonly assumptions?: readonly string[];
  readonly evidence?: readonly string[];
  readonly rejectedAlternatives?: readonly RejectedAlternative[];
  readonly revisitTrigger?: string;
  readonly rawTrail?: readonly string[];
}

export interface NoteValue extends NoteInput {
  readonly id: string;
  readonly proposedForget?: true;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DecisionValue extends DecisionInput {
  readonly id: string;
  readonly number: number;
  readonly revision?: number;
  readonly status: "proposed" | "adopted";
  readonly proposedAt: string;
  readonly updatedAt: string;
}

export type MemorySlot = NoteValue | DecisionValue | { readonly floor: number };

export type MemoryWrite = {
  readonly key: string;
  readonly value: MemorySlot;
};

const nat = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const text = (value: unknown, min: number, max: number): value is string =>
  typeof value === "string" &&
  [...value].length >= min &&
  [...value].length <= max;

const keysWithin = (
  value: Record<string, unknown>,
  allowed: readonly string[],
) => Object.keys(value).every((key) => allowed.includes(key));

function stringList(
  value: unknown,
  maxItems: number,
  maxLength: number,
  pattern?: RegExp,
): string[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxItems) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (!text(item, 1, maxLength)) return undefined;
    if (pattern !== undefined && !pattern.test(item)) return undefined;
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const SCOPE = /^[a-z0-9][a-z0-9._:/-]*$/;
export const TAG = /^[a-z0-9][a-z0-9._:-]*$/;
const NOTE_LINK = /^note-[0-9]{1,9}$/;
const NOTE_REF = /^(?:(?:device|project\/[0-9a-f]{16})\/)?note-([0-9]{1,9})$/;

export const cloudNoteId = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const match = NOTE_REF.exec(value);
  if (match === null) return undefined;
  const number = Number(match[1]);
  return Number.isSafeInteger(number) && number >= 1
    ? `note-${number}`
    : undefined;
};

function day(value: unknown): value is string {
  return (
    typeof value === "string" &&
    DAY.test(value) &&
    !Number.isNaN(Date.parse(`${value}T00:00:00.000Z`)) &&
    new Date(Date.parse(`${value}T00:00:00.000Z`))
      .toISOString()
      .startsWith(value)
  );
}

export function validateNoteInput(
  input: unknown,
  now: number,
): NoteInput | undefined {
  if (!isObject(input)) return undefined;
  if (
    !keysWithin(input, [
      "text",
      "level",
      "kind",
      "date",
      "scope",
      "tags",
      "links",
      "rawTrail",
    ])
  )
    return undefined;
  if (input.level !== undefined && input.level !== "project") return undefined;
  if (!text(input.text, 1, 8000)) return undefined;
  const kind = input.kind === undefined ? "note" : input.kind;
  if (kind !== "note" && kind !== "brainstorm") return undefined;
  let date: string | undefined;
  if (input.date !== undefined) {
    if (!day(input.date)) return undefined;
    date = input.date;
  } else if (kind === "brainstorm") {
    date = new Date(now).toISOString().slice(0, 10);
  }
  const scope = input.scope === null ? undefined : input.scope;
  if (
    scope !== undefined &&
    !(typeof scope === "string" && text(scope, 1, 64) && SCOPE.test(scope))
  )
    return undefined;
  const tags = stringList(input.tags, 16, 40, TAG);
  const linkRefs = stringList(input.links, 16, 40, NOTE_REF);
  const normalized = linkRefs?.map((link) => cloudNoteId(link));
  if (normalized?.some((link) => link === undefined)) return undefined;
  const links = normalized?.filter(
    (link, index, all): link is string => all.indexOf(link) === index,
  );
  const rawTrail = stringList(input.rawTrail, 32, 2000);
  if (tags === undefined || links === undefined || rawTrail === undefined)
    return undefined;
  return {
    kind,
    text: input.text,
    ...(date === undefined ? {} : { date }),
    ...(scope === undefined ? {} : { scope }),
    tags,
    links,
    ...(rawTrail.length === 0 ? {} : { rawTrail }),
  };
}

function rejectedList(value: unknown): RejectedAlternative[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16) return undefined;
  const out: RejectedAlternative[] = [];
  for (const item of value) {
    if (
      !isObject(item) ||
      Object.keys(item).sort().join() !== "alternative,reason"
    )
      return undefined;
    if (!text(item.alternative, 1, 1000) || !text(item.reason, 1, 1000))
      return undefined;
    out.push({ alternative: item.alternative, reason: item.reason });
  }
  return out;
}

export function validateDecisionInput(
  input: unknown,
): DecisionInput | undefined {
  if (!isObject(input)) return undefined;
  if (
    !keysWithin(input, [
      "title",
      "text",
      "consequences",
      "premises",
      "assumptions",
      "evidence",
      "rejectedAlternatives",
      "revisitTrigger",
      "rawTrail",
    ])
  )
    return undefined;
  if (!text(input.title, 1, 200) || !text(input.text, 1, 8000))
    return undefined;
  if (input.consequences !== undefined && !text(input.consequences, 1, 4000))
    return undefined;
  const premises = stringList(input.premises, 32, 1000);
  const assumptions = stringList(input.assumptions, 32, 1000);
  const evidence = stringList(input.evidence, 32, 1000);
  const rawTrail = stringList(input.rawTrail, 32, 2000);
  const rejectedAlternatives = rejectedList(input.rejectedAlternatives);
  if (
    premises === undefined ||
    assumptions === undefined ||
    evidence === undefined ||
    rawTrail === undefined ||
    rejectedAlternatives === undefined
  )
    return undefined;
  if (
    input.revisitTrigger !== undefined &&
    !text(input.revisitTrigger, 1, 1000)
  )
    return undefined;
  return {
    title: input.title,
    text: input.text,
    ...(input.consequences === undefined
      ? {}
      : { consequences: input.consequences }),
    ...(premises.length === 0 ? {} : { premises }),
    ...(assumptions.length === 0 ? {} : { assumptions }),
    ...(evidence.length === 0 ? {} : { evidence }),
    ...(rejectedAlternatives.length === 0 ? {} : { rejectedAlternatives }),
    ...(input.revisitTrigger === undefined
      ? {}
      : { revisitTrigger: input.revisitTrigger }),
    ...(rawTrail.length === 0 ? {} : { rawTrail }),
  };
}

export function noteEffect(
  input: NoteInput & { readonly number: number; readonly time: number },
) {
  const { number, time, ...fields } = input;
  const at = new Date(time).toJSON();
  const id = `note-${number}`;
  const event = {
    key: `note:${number}`,
    id,
    kind: fields.kind,
    text: fields.text,
    ...(fields.date === undefined ? {} : { date: fields.date }),
    ...(fields.scope === undefined ? {} : { scope: fields.scope }),
    tags: fields.tags,
    links: fields.links,
    ...(fields.rawTrail === undefined ? {} : { rawTrail: fields.rawTrail }),
  };
  const value: NoteValue = {
    id,
    kind: fields.kind,
    text: fields.text,
    ...(fields.date === undefined ? {} : { date: fields.date }),
    ...(fields.scope === undefined ? {} : { scope: fields.scope }),
    tags: fields.tags,
    links: fields.links,
    ...(fields.rawTrail === undefined ? {} : { rawTrail: fields.rawTrail }),
    createdAt: at,
    updatedAt: at,
  };
  return {
    events: [event],
    writes: [
      { key: "notes", value: { floor: number } },
      { key: id, value },
    ] satisfies MemoryWrite[],
    result: {
      id,
      revision: 1,
      kind: value.kind,
      text: value.text,
      ...(value.date === undefined ? {} : { date: value.date }),
      ...(value.scope === undefined ? {} : { scope: value.scope }),
      tags: value.tags,
      links: value.links,
      ...(value.rawTrail === undefined ? {} : { rawTrail: value.rawTrail }),
      createdAt: at,
      updatedAt: at,
    },
  };
}

export interface SimilarNote {
  readonly id: string;
  readonly firstLine: {
    readonly kind: "untrusted";
    readonly source: string;
    readonly receivedAt: string;
    readonly text: string;
  };
  readonly scope: string | null;
}

export function sharedNoteMatches(
  entries: readonly {
    readonly entry: { readonly number: number; readonly key: string };
    readonly note: NoteValue;
  }[],
  note: Pick<NoteInput, "text" | "scope">,
): {
  readonly exact?: string;
  readonly conflicts: readonly string[];
  readonly similar: readonly SimilarNote[];
} {
  const matches = textMatcher(note.text);
  const wanted = new Set(terms(note.text).map(stem));
  const overlaps: { readonly number: number; readonly key: string }[] = [];
  const notes = new Map<string, NoteValue>();
  const documents: (DocumentTerms & {
    readonly note: { readonly number: number; readonly key: string };
  })[] = [];
  for (const { entry, note: other } of entries) {
    if (other.scope !== note.scope) continue;
    const match = matches(other.text);
    if (match === "duplicate")
      return { exact: entry.key, conflicts: [], similar: [] };
    if (match === "overlap") overlaps.push(entry);
    notes.set(entry.key, other);
    documents.push({
      note: entry,
      ...countTerms([other.text, ...other.tags].join(" "), wanted),
    });
  }
  const conflicts = conflictingNotes(
    scoreDocuments(documents, termStatistics(documents, wanted)),
    overlaps,
  ).map(({ key }) => key);
  const similar = conflicts.slice(0, 3).map((key) => {
    const other = notes.get(key)!;
    return {
      id: key,
      firstLine: {
        kind: "untrusted" as const,
        source: `memory:${key}`,
        receivedAt: other.updatedAt,
        text: other.text
          .split(/[\r\n\u0085\u2028\u2029]/u, 1)[0]!
          .split("⟦")
          .join("(")
          .split("⟧")
          .join(")"),
      },
      scope: other.scope ?? null,
    };
  });
  return { conflicts, similar };
}

export const decisionId = (number: number): string =>
  `ADR-${String(number).padStart(3, "0")}`;

export const decisionNumber = (id: unknown): number | undefined => {
  if (typeof id !== "string" || !/^ADR-[0-9]{3,16}$/.test(id)) return undefined;
  const number = Number(id.slice("ADR-".length));
  return Number.isSafeInteger(number) &&
    number >= 1 &&
    decisionId(number) === id
    ? number
    : undefined;
};

export const decisionRevision = (value: {
  readonly revision?: number;
}): number => value.revision ?? 1;

const validDecisionRevision = (value: unknown): boolean =>
  value === undefined || (nat(value) && value >= 1);

export function decisionEffect(
  input: DecisionInput & { readonly number: number; readonly time: number },
) {
  const { number, time, ...fields } = input;
  const at = new Date(time).toJSON();
  const id = decisionId(number);
  const chain = {
    ...(fields.consequences === undefined
      ? {}
      : { consequences: fields.consequences }),
    ...(fields.premises === undefined ? {} : { premises: fields.premises }),
    ...(fields.assumptions === undefined
      ? {}
      : { assumptions: fields.assumptions }),
    ...(fields.evidence === undefined ? {} : { evidence: fields.evidence }),
    ...(fields.rejectedAlternatives === undefined
      ? {}
      : { rejectedAlternatives: fields.rejectedAlternatives }),
    ...(fields.revisitTrigger === undefined
      ? {}
      : { revisitTrigger: fields.revisitTrigger }),
    ...(fields.rawTrail === undefined ? {} : { rawTrail: fields.rawTrail }),
  };
  const event = {
    key: `decision:${number}`,
    id,
    number,
    title: fields.title,
    text: fields.text,
    ...chain,
    status: "proposed" as const,
    proposedAt: at,
  };
  const value: DecisionValue = {
    id,
    number,
    title: fields.title,
    text: fields.text,
    ...chain,
    status: "proposed",
    proposedAt: at,
    updatedAt: at,
  };
  return {
    events: [event],
    writes: [
      { key: "decisions", value: { floor: number } },
      { key: `decision-${number}`, value },
    ] satisfies MemoryWrite[],
    result: {
      id,
      number,
      status: "proposed" as const,
      revision: 1,
      title: value.title,
      text: value.text,
      ...chain,
      proposedAt: at,
      updatedAt: at,
    },
  };
}

export function noteEvent(
  event: Record<string, unknown>,
  time: number,
):
  | {
      readonly kind: "note";
      readonly number: number;
      readonly slotKey: string;
      readonly fields: NoteInput;
    }
  | undefined {
  const match =
    typeof event.key === "string" ? /^note:([1-9]\d*)$/.exec(event.key) : null;
  if (match === null) return undefined;
  const number = Number(match[1]);
  if (!Number.isSafeInteger(number) || event.id !== `note-${number}`)
    return undefined;
  if (
    !keysWithin(event, [
      "key",
      "id",
      "kind",
      "text",
      "date",
      "scope",
      "tags",
      "links",
      "rawTrail",
    ])
  )
    return undefined;
  const fields = validateNoteInput(
    {
      kind: event.kind,
      text: event.text,
      ...(event.date === undefined ? {} : { date: event.date }),
      ...(event.scope === undefined ? {} : { scope: event.scope }),
      tags: event.tags,
      links: event.links,
      ...(event.rawTrail === undefined ? {} : { rawTrail: event.rawTrail }),
    },
    time,
  );
  return fields === undefined
    ? undefined
    : { kind: "note" as const, number, slotKey: `note-${number}`, fields };
}

export function decisionEvent(event: Record<string, unknown>):
  | {
      readonly kind: "decision";
      readonly number: number;
      readonly slotKey: string;
      readonly fields: DecisionInput;
    }
  | undefined {
  const match =
    typeof event.key === "string"
      ? /^decision:([1-9]\d*)$/.exec(event.key)
      : null;
  if (match === null) return undefined;
  const number = Number(match[1]);
  if (
    !Number.isSafeInteger(number) ||
    event.id !== decisionId(number) ||
    event.number !== number
  )
    return undefined;
  if (event.status !== "proposed") return undefined;
  if (
    !keysWithin(event, [
      "key",
      "id",
      "number",
      "title",
      "text",
      "consequences",
      "premises",
      "assumptions",
      "evidence",
      "rejectedAlternatives",
      "revisitTrigger",
      "rawTrail",
      "status",
      "proposedAt",
    ])
  )
    return undefined;
  const fields = validateDecisionInput({
    title: event.title,
    text: event.text,
    ...(event.consequences === undefined
      ? {}
      : { consequences: event.consequences }),
    ...(event.premises === undefined ? {} : { premises: event.premises }),
    ...(event.assumptions === undefined
      ? {}
      : { assumptions: event.assumptions }),
    ...(event.evidence === undefined ? {} : { evidence: event.evidence }),
    ...(event.rejectedAlternatives === undefined
      ? {}
      : { rejectedAlternatives: event.rejectedAlternatives }),
    ...(event.revisitTrigger === undefined
      ? {}
      : { revisitTrigger: event.revisitTrigger }),
    ...(event.rawTrail === undefined ? {} : { rawTrail: event.rawTrail }),
  });
  return fields === undefined
    ? undefined
    : {
        kind: "decision" as const,
        number,
        slotKey: `decision-${number}`,
        fields,
      };
}

const stamp = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 40 &&
  !Number.isNaN(Date.parse(value));

function noteFieldsValid(value: Record<string, unknown>): boolean {
  if (value.kind !== "note" && value.kind !== "brainstorm") return false;
  if (!text(value.text, 1, 8000)) return false;
  if (value.date !== undefined && !day(value.date)) return false;
  if (
    value.scope !== undefined &&
    !(
      typeof value.scope === "string" &&
      text(value.scope, 1, 64) &&
      SCOPE.test(value.scope)
    )
  )
    return false;
  if (stringList(value.tags, 16, 40, TAG) === undefined) return false;
  if (stringList(value.links, 16, 40, NOTE_LINK) === undefined) return false;
  if (
    value.rawTrail !== undefined &&
    stringList(value.rawTrail, 32, 2000) === undefined
  )
    return false;
  return true;
}

function decisionFieldsValid(value: Record<string, unknown>): boolean {
  if (!text(value.title, 1, 200) || !text(value.text, 1, 8000)) return false;
  if (value.consequences !== undefined && !text(value.consequences, 1, 4000))
    return false;
  if (stringList(value.premises, 32, 1000) === undefined) return false;
  if (stringList(value.assumptions, 32, 1000) === undefined) return false;
  if (stringList(value.evidence, 32, 1000) === undefined) return false;
  if (
    value.rawTrail !== undefined &&
    stringList(value.rawTrail, 32, 2000) === undefined
  )
    return false;
  if (
    value.rejectedAlternatives !== undefined &&
    rejectedList(value.rejectedAlternatives) === undefined
  )
    return false;
  if (
    value.revisitTrigger !== undefined &&
    !text(value.revisitTrigger, 1, 1000)
  )
    return false;
  return true;
}

export function memorySlotValid(key: string, value: unknown): boolean {
  if (!isObject(value)) return false;
  if (key === "notes" || key === "decisions")
    return Object.keys(value).sort().join() === "floor" && nat(value.floor);
  const note = /^note-([1-9]\d*)$/.exec(key);
  if (note !== null) {
    return (
      value.id === key &&
      (value.proposedForget === undefined || value.proposedForget === true) &&
      keysWithin(value, [
        "id",
        "kind",
        "text",
        "proposedForget",
        "date",
        "scope",
        "tags",
        "links",
        "rawTrail",
        "createdAt",
        "updatedAt",
      ]) &&
      noteFieldsValid(value) &&
      stamp(value.createdAt) &&
      stamp(value.updatedAt)
    );
  }
  const decision = /^decision-([1-9]\d*)$/.exec(key);
  if (decision !== null) {
    const number = Number(decision[1]);
    return (
      Number.isSafeInteger(number) &&
      value.id === decisionId(number) &&
      value.number === number &&
      (value.status === "proposed" || value.status === "adopted") &&
      keysWithin(value, [
        "id",
        "number",
        "revision",
        "title",
        "text",
        "consequences",
        "premises",
        "assumptions",
        "evidence",
        "rejectedAlternatives",
        "revisitTrigger",
        "rawTrail",
        "status",
        "proposedAt",
        "updatedAt",
      ]) &&
      validDecisionRevision(value.revision) &&
      decisionFieldsValid(value) &&
      stamp(value.proposedAt) &&
      stamp(value.updatedAt)
    );
  }
  return false;
}

function similarNoteValid(value: unknown): boolean {
  if (!isObject(value)) return false;
  if (
    !keysWithin(value, ["id", "firstLine", "scope"]) ||
    typeof value.id !== "string" ||
    !/^note-[1-9]\d*$/.test(value.id) ||
    !isObject(value.firstLine)
  )
    return false;
  const { firstLine } = value;
  if (
    !keysWithin(firstLine, ["kind", "source", "receivedAt", "text"]) ||
    firstLine.kind !== "untrusted" ||
    firstLine.source !== `memory:${value.id}` ||
    typeof firstLine.text !== "string" ||
    !stamp(firstLine.receivedAt)
  )
    return false;
  return (
    value.scope === null ||
    (typeof value.scope === "string" &&
      text(value.scope, 1, 64) &&
      SCOPE.test(value.scope))
  );
}

export function noteOutcomeValid(result: unknown): boolean {
  if (!isObject(result)) return false;
  if (result.revision !== 1) return false;
  if (typeof result.id !== "string" || !/^note-[1-9]\d*$/.test(result.id))
    return false;
  return (
    keysWithin(result, [
      "id",
      "revision",
      "kind",
      "text",
      "date",
      "scope",
      "tags",
      "links",
      "rawTrail",
      "createdAt",
      "updatedAt",
      "similar",
    ]) &&
    noteFieldsValid(result) &&
    stamp(result.createdAt) &&
    stamp(result.updatedAt) &&
    (result.similar === undefined ||
      (Array.isArray(result.similar) &&
        result.similar.length <= 3 &&
        result.similar.every(similarNoteValid)))
  );
}

export function decisionOutcomeValid(result: unknown): boolean {
  if (!isObject(result)) return false;
  if (result.revision !== 1) return false;
  if (!nat(result.number) || result.number < 1) return false;
  return (
    result.id === decisionId(result.number) &&
    (result.status === "proposed" || result.status === "adopted") &&
    keysWithin(result, [
      "id",
      "number",
      "status",
      "revision",
      "title",
      "text",
      "consequences",
      "premises",
      "assumptions",
      "evidence",
      "rejectedAlternatives",
      "revisitTrigger",
      "rawTrail",
      "proposedAt",
      "updatedAt",
    ]) &&
    decisionFieldsValid(result) &&
    stamp(result.proposedAt) &&
    stamp(result.updatedAt)
  );
}

export interface ForgetInput {
  readonly id: string;
  readonly withdraw: boolean;
}

export function forgetEffect({
  id,
  withdraw,
  time,
  existing,
}: ForgetInput & {
  readonly time: number;
  readonly existing: NoteValue | undefined;
}) {
  const number = Number(id.slice("note-".length));
  const events = [{ key: `forget:${number}`, id, withdraw }];
  if (existing === undefined)
    return {
      events,
      writes: [] satisfies MemoryWrite[],
      result: { status: "not_found" as const, id },
    };
  const marked = existing.proposedForget === true;
  if (marked !== withdraw)
    return {
      events,
      writes: [] satisfies MemoryWrite[],
      result: {
        status: withdraw
          ? ("not_proposed" as const)
          : ("already_proposed" as const),
        id,
        note: existing,
      },
    };
  const { proposedForget: _proposal, ...kept } = existing;
  const note: NoteValue = {
    ...kept,
    ...(withdraw ? {} : { proposedForget: true as const }),
    updatedAt: new Date(time).toJSON(),
  };
  return {
    events,
    writes: [{ key: id, value: note }] satisfies MemoryWrite[],
    result: {
      status: withdraw ? ("withdrawn" as const) : ("proposed" as const),
      id,
      note,
    },
  };
}

export function forgetEvent(event: Record<string, unknown>):
  | {
      readonly id: string;
      readonly withdraw: boolean;
    }
  | undefined {
  if (Object.keys(event).sort().join() !== "id,key,withdraw") return undefined;
  const match =
    typeof event.key === "string"
      ? /^forget:([1-9]\d*)$/.exec(event.key)
      : null;
  if (match === null) return undefined;
  const number = Number(match[1]);
  if (
    !Number.isSafeInteger(number) ||
    event.id !== `note-${number}` ||
    typeof event.withdraw !== "boolean"
  )
    return undefined;
  return { id: `note-${number}`, withdraw: event.withdraw };
}

export function forgetOutcomeValid(result: unknown): boolean {
  if (!isObject(result)) return false;
  const status = result.status;
  if (
    status !== "proposed" &&
    status !== "already_proposed" &&
    status !== "withdrawn" &&
    status !== "not_proposed" &&
    status !== "not_found"
  )
    return false;
  if (typeof result.id !== "string" || !/^note-[1-9]\d*$/.test(result.id))
    return false;
  const keys = Object.keys(result).sort().join();
  if (status === "not_found") return keys === "id,status";
  if (keys !== "id,note,status" || !isObject(result.note)) return false;
  if (!memorySlotValid(result.id, result.note)) return false;
  const marked = result.note.proposedForget === true;
  return status === "proposed" || status === "already_proposed"
    ? marked
    : !marked;
}
