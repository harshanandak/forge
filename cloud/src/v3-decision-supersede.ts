import { hosted } from "./hosted-registration.ts";
import {
  canonicalJson,
  digestBytes,
  isObject,
} from "../../src/core/config/pointer.ts";
import type { DecisionValue } from "../../src/hosted/families.ts";

const decisionRecords = () =>
  hosted.records("memory").actions["decision.propose"];

export type SupersedeApproval = (
  | { readonly by: "owner"; readonly quote: string }
  | { readonly by: "agent"; readonly reason: string }
) & { readonly at: string };

export interface SupersedeDecisionValue extends Omit<DecisionValue, "status"> {
  readonly status: "proposed" | "adopted" | "superseded";
  readonly approval?: SupersedeApproval;
  readonly supersedes?: string;
  readonly supersededBy?: string;
  readonly pendingDocTargets?: readonly string[];
}

export interface DocSyncObligation {
  readonly decisionId: string;
  readonly decisionRevision: 1;
  readonly target: string;
  readonly status: "pending";
  readonly supersedes: string;
}

export interface SupersedeInput {
  readonly id: string;
  readonly expectRevision: number;
  readonly title: string;
  readonly text: string;
  readonly consequences?: string;
  readonly docTargets?: readonly string[];
}

export interface SupersedeWrite {
  readonly key: string;
  readonly value:
    SupersedeDecisionValue | DocSyncObligation | { readonly floor: number };
}

export interface SupersedeArgs {
  readonly predecessor: SupersedeDecisionValue | undefined;
  readonly floor: number;
  readonly input: SupersedeInput;
  readonly approval: SupersedeApproval;
  readonly time: number;
  readonly existingSuccessor?: unknown;
}

const nat = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const text = (v: unknown, min: number, max: number): v is string =>
  typeof v === "string" && [...v].length >= min && [...v].length <= max;
const fail = (code: string, message: string) => ({
  ok: false as const,
  code,
  message,
});
const bad = (reason: string) => ({ ok: false as const, reason });
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const stamp = (v: unknown): v is string =>
  typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v));

const validApproval = (v: unknown): v is SupersedeApproval => {
  if (!isObject(v) || !stamp(v.at)) return false;
  const keys = Object.keys(v).sort().join();
  if (v.by === "owner") return keys === "at,by,quote" && text(v.quote, 1, 2000);
  if (v.by === "agent")
    return keys === "at,by,reason" && text(v.reason, 1, 2000);
  return false;
};

export const obligationKey = (number: number, target: string): string =>
  `doc-sync-${number}-${digestBytes(target).slice(7, 23)}`;

export function normalizeDocTargets(raw: unknown): string[] | undefined {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 32) return undefined;
  const seen = new Set<string>();
  for (const item of raw) {
    if (!text(item, 1, 400) || !item.trim() || /[\0\\]|^\/|\/$/.test(item))
      return undefined;
    const parts = item.split("/").filter((p) => p !== ".");
    if (parts.length === 0 || parts.some((p) => p === ".." || p === ""))
      return undefined;
    const target = parts.join("/");
    if (/^[A-Za-z]:/.test(target)) return undefined;
    seen.add(target);
  }
  return [...seen];
}

const INPUT_KEYS = [
  "id",
  "expectRevision",
  "title",
  "text",
  "consequences",
  "docTargets",
];
const optCons = (c: string | undefined) =>
  c === undefined ? {} : { consequences: c };

export function validateSupersedeInput(
  input: unknown,
): SupersedeInput | undefined {
  if (
    !isObject(input) ||
    !Object.keys(input).every((k) => INPUT_KEYS.includes(k))
  )
    return undefined;
  const docTargets = normalizeDocTargets(input.docTargets);
  if (
    decisionRecords().number(input.id) === undefined ||
    !nat(input.expectRevision) ||
    input.expectRevision < 1 ||
    !text(input.title, 1, 200) ||
    !text(input.text, 1, 8000) ||
    (input.consequences !== undefined && !text(input.consequences, 1, 4000)) ||
    docTargets === undefined
  )
    return undefined;
  return {
    id: input.id as string,
    expectRevision: input.expectRevision,
    title: input.title,
    text: input.text,
    ...optCons(input.consequences),
    ...(docTargets.length === 0 ? {} : { docTargets }),
  };
}

export function supersedeEffect(args: SupersedeArgs) {
  const { predecessor, floor, input, approval, time, existingSuccessor } = args;
  if (!nat(floor)) return fail("INPUT_INVALID", "Invalid decision floor");
  if (!validApproval(approval))
    return fail("INPUT_INVALID", "Invalid decision approval");
  if (!predecessor)
    return fail("NOT_FOUND", `Decision ${input.id} was not found`);
  const p = predecessor;
  if (p.id !== decisionRecords().id(p.number))
    return fail(
      "INPUT_CONFLICT",
      `Predecessor id ${p.id} does not match number ${p.number}`,
    );
  if (p.number > floor)
    return fail(
      "INPUT_CONFLICT",
      `Predecessor ${p.id} number ${p.number} exceeds floor ${floor}`,
    );
  if (predecessor.id !== input.id)
    return fail(
      "INPUT_CONFLICT",
      `Predecessor ${predecessor.id} does not match ${input.id}`,
    );
  const currentRevision = decisionRecords().revision(predecessor);
  if (currentRevision !== input.expectRevision)
    return fail(
      "REVISION_CONFLICT",
      `Decision ${input.id} revision is ${currentRevision}`,
    );
  if (predecessor.status !== "adopted")
    return fail(
      "INPUT_CONFLICT",
      `Decision ${input.id} is ${predecessor.status}`,
    );
  if (existingSuccessor !== undefined)
    return fail(
      "INPUT_CONFLICT",
      `Successor decision-${floor + 1} already exists`,
    );
  const targets = normalizeDocTargets(input.docTargets);
  if (!targets) return fail("INPUT_INVALID", "Invalid doc target path");
  const number = floor + 1;
  const id = decisionRecords().id(number);
  const at = new Date(time).toJSON();
  const predecessorRevision = currentRevision + 1;
  if (!nat(number) || !nat(predecessorRevision))
    return fail("INPUT_CONFLICT", "Decision number or revision is exhausted");
  const docTargets = [
    ...new Set([...(predecessor.pendingDocTargets ?? []), ...targets]),
  ];
  const obligations = docTargets.map((target) => ({
    key: obligationKey(number, target),
    target,
    decisionId: id,
    decisionRevision: 1 as const,
    status: "pending" as const,
  }));
  const writes: SupersedeWrite[] = [
    { key: "decisions", value: { floor: number } },
    {
      key: `decision-${predecessor.number}`,
      value: {
        ...structuredClone(predecessor),
        revision: predecessorRevision,
        status: "superseded",
        supersededBy: id,
        updatedAt: at,
      },
    },
    {
      key: `decision-${number}`,
      value: {
        id,
        number,
        revision: 1,
        title: input.title,
        text: input.text,
        ...optCons(input.consequences),
        status: "adopted",
        proposedAt: approval.at,
        updatedAt: at,
        approval: structuredClone(approval),
        supersedes: predecessor.id,
        ...(docTargets.length === 0 ? {} : { pendingDocTargets: docTargets }),
      },
    },
    ...obligations.map(({ key, ...item }) => ({
      key,
      value: { ...item, supersedes: predecessor.id },
    })),
  ];
  return {
    ok: true as const,
    value: {
      writes,
      result: {
        status: "superseded" as const,
        id,
        revision: 1 as const,
        predecessorId: predecessor.id,
        predecessorRevision,
        docTargets,
        obligations,
      },
    },
  };
}

export function validateSupersedeWrites(
  args: SupersedeArgs & { readonly writes: readonly SupersedeWrite[] },
) {
  const expected = supersedeEffect(args);
  if (!expected.ok) return bad(expected.message);
  const exp = new Map(expected.value.writes.map((w) => [w.key, w.value]));
  const act = new Map<string, unknown>();
  for (const w of args.writes) {
    if (act.has(w.key)) return bad(`duplicate write key ${w.key}`);
    act.set(w.key, w.value);
  }
  for (const k of exp.keys())
    if (!act.has(k)) return bad(`missing write key ${k}`);
  for (const k of act.keys())
    if (!exp.has(k)) return bad(`unexpected write key ${k}`);
  const number = args.floor + 1;
  const succId = decisionRecords().id(number);
  const predKey = `decision-${args.predecessor!.number}`;
  const succKey = `decision-${number}`;
  const aPred = act.get(predKey);
  if (!isObject(aPred)) return bad(`invalid predecessor record ${predKey}`);
  if (aPred.supersededBy !== succId)
    return bad(`predecessor supersededBy must link to ${succId}`);
  if (!same(aPred, exp.get(predKey)))
    return bad("predecessor changed a field outside the transition");
  const aSucc = act.get(succKey);
  if (!isObject(aSucc)) return bad(`invalid successor record ${succKey}`);
  if (aSucc.supersedes !== args.predecessor!.id)
    return bad(`successor supersedes must link to ${args.predecessor!.id}`);
  if (aSucc.status !== "adopted" || aSucc.revision !== 1)
    return bad("successor must be adopted at revision 1");
  if (!same(aSucc.approval, args.approval))
    return bad("successor approval does not match expected approval");
  if (!same(aSucc, exp.get(succKey)))
    return bad("successor record does not match expected state");
  for (const [k, e] of exp) {
    if (k === predKey || k === succKey) continue;
    const a = act.get(k);
    if (
      k.startsWith("doc-sync-") &&
      isObject(a) &&
      (a.decisionId !== succId || a.supersedes !== args.predecessor!.id)
    )
      return bad(`obligation ${k} links another decision`);
    if (!same(a, e)) return bad(`write ${k} does not match expected state`);
  }
  return { ok: true as const };
}
