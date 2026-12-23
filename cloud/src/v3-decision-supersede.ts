import {
  canonicalJson,
  digestBytes,
  isObject,
} from "../../src/core/config/pointer.ts";
import {
  decisionId,
  decisionNumber,
  decisionRevision,
  type DecisionValue,
} from "./v3-memory.ts";

export interface SupersedeDecisionValue extends Omit<DecisionValue, "status"> {
  readonly status: "proposed" | "adopted" | "superseded";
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
  readonly predecessorRevision: number | undefined;
  readonly floor: number;
  readonly input: SupersedeInput;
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

export const obligationKey = (number: number, target: string): string =>
  `doc-sync-${number}-${digestBytes(target).slice(7, 23)}`;

export function normalizeDocTargets(raw: unknown): string[] | undefined {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 32) return undefined;
  const seen = new Set<string>();
  for (const item of raw) {
    if (
      !text(item, 1, 400) ||
      !item.trim() ||
      /[\0\\]|^\/|\/$|^[A-Za-z]:/.test(item)
    )
      return undefined;
    const parts = item.split("/").filter((p) => p !== ".");
    if (parts.length === 0 || parts.some((p) => p === ".." || p === ""))
      return undefined;
    seen.add(parts.join("/"));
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
    decisionNumber(input.id) === undefined ||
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
    ...(input.consequences === undefined
      ? {}
      : { consequences: input.consequences }),
    ...(docTargets.length === 0 ? {} : { docTargets }),
  };
}

export function supersedeEffect(args: SupersedeArgs) {
  const { predecessor, floor, input, time, existingSuccessor } = args;
  if (!nat(floor)) return fail("INPUT_INVALID", "Invalid decision floor");
  if (!predecessor)
    return fail("NOT_FOUND", `Decision ${input.id} was not found`);
  if (predecessor.id !== input.id)
    return fail(
      "INPUT_CONFLICT",
      `Predecessor ${predecessor.id} does not match ${input.id}`,
    );
  const currentRevision =
    args.predecessorRevision ?? decisionRevision(predecessor);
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
  const id = decisionId(number);
  const at = new Date(time).toJSON();
  const predecessorRevision = currentRevision + 1;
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
        ...predecessor,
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
        ...(input.consequences === undefined
          ? {}
          : { consequences: input.consequences }),
        status: "adopted",
        proposedAt: at,
        updatedAt: at,
        supersedes: predecessor.id,
        ...(docTargets.length === 0 ? {} : { pendingDocTargets: docTargets }),
      },
    },
    ...obligations.map(({ key, target }) => ({
      key,
      value: {
        decisionId: id,
        decisionRevision: 1 as const,
        target,
        status: "pending" as const,
        supersedes: predecessor.id,
      },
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
  const expectedByKey = new Map(
    expected.value.writes.map((w) => [w.key, w.value]),
  );
  const actualByKey = new Map<string, unknown>();
  for (const w of args.writes) {
    if (actualByKey.has(w.key)) return bad(`duplicate write key ${w.key}`);
    actualByKey.set(w.key, w.value);
  }
  for (const k of expectedByKey.keys())
    if (!actualByKey.has(k)) return bad(`missing write key ${k}`);
  for (const k of actualByKey.keys())
    if (!expectedByKey.has(k)) return bad(`unexpected write key ${k}`);
  const number = args.floor + 1;
  const successorId = decisionId(number);
  const predKey = `decision-${args.predecessor!.number}`;
  const succKey = `decision-${number}`;
  const actualPred = actualByKey.get(predKey);
  const expectedPred = expectedByKey.get(predKey)! as SupersedeDecisionValue;
  if (!isObject(actualPred))
    return bad(`invalid predecessor record ${predKey}`);
  if (actualPred.supersededBy !== successorId)
    return bad(`predecessor supersededBy must link to ${successorId}`);
  if (actualPred.status !== "superseded")
    return bad("predecessor status must be superseded");
  if (actualPred.revision !== expectedPred.revision)
    return bad("predecessor revision mismatch");
  if (canonicalJson(actualPred) !== canonicalJson(expectedPred))
    return bad("predecessor changed a field outside the transition");
  const actualSucc = actualByKey.get(succKey);
  const expectedSucc = expectedByKey.get(succKey)!;
  if (!isObject(actualSucc)) return bad(`invalid successor record ${succKey}`);
  if (actualSucc.supersedes !== args.predecessor!.id)
    return bad(`successor supersedes must link to ${args.predecessor!.id}`);
  if (actualSucc.status !== "adopted" || actualSucc.revision !== 1)
    return bad("successor must be adopted at revision 1");
  if (canonicalJson(actualSucc) !== canonicalJson(expectedSucc))
    return bad("successor record does not match expected state");
  for (const [k, exp] of expectedByKey) {
    if (k === predKey || k === succKey) continue;
    const act = actualByKey.get(k);
    if (
      k.startsWith("doc-sync-") &&
      isObject(act) &&
      (act.decisionId !== successorId ||
        act.supersedes !== args.predecessor!.id)
    )
      return bad(`obligation ${k} links another decision`);
    if (canonicalJson(act) !== canonicalJson(exp))
      return bad(`write ${k} does not match expected state`);
  }
  return { ok: true as const };
}
