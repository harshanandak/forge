import { expect, setDefaultTimeout, test } from "bun:test";
import { canonicalJson } from "../../src/core/config/pointer.ts";
import { AGENT_MCP_TOOLS } from "../../cloud/src/clerk-mcp.ts";
import { MEMORY_TOOLS } from "../../cloud/src/hosted-registration.ts";
import { authorityFault } from "../../cloud/src/v3-authority.ts";
import {
  obligationKey,
  supersedeEffect,
  validateSupersedeInput,
  validateSupersedeWrites,
  type SupersedeApproval,
  type SupersedeDecisionValue,
  type SupersedeInput,
  type SupersedeWrite,
} from "../../cloud/src/v3-decision-supersede.ts";
import { decisionEffect } from "../../src/blocks/memory/hosted-records.ts";
import { verifyRecordFrame } from "../../cloud/src/v3-record-transitions.ts";
import type { Frame } from "../../cloud/src/v3-store.ts";

setDefaultTimeout(30_000);

const TIME = Date.parse("2026-12-23T06:00:00.000Z");
const AT = new Date(TIME).toJSON();
const APPROVAL_AT = "2026-12-23T05:55:00.000Z";
const OWNER_APPROVAL: SupersedeApproval = {
  by: "owner",
  quote: "adopt v2 storage",
  at: APPROVAL_AT,
};

const adoptedPredecessor = (
  overrides: Partial<SupersedeDecisionValue> = {},
): SupersedeDecisionValue => ({
  id: "ADR-001",
  number: 1,
  revision: 2,
  title: "Use v1 storage",
  text: "Original storage choice",
  consequences: "Simple local layout",
  premises: ["Single writer"],
  status: "adopted",
  proposedAt: "2026-12-20T00:00:00.000Z",
  updatedAt: "2026-12-21T00:00:00.000Z",
  pendingDocTargets: ["docs/old.md"],
  ...overrides,
});

const validInput = (
  overrides: Partial<SupersedeInput> = {},
): SupersedeInput => ({
  id: "ADR-001",
  expectRevision: 2,
  title: "Use v2 storage",
  text: "Atomic supersession storage",
  consequences: "Tracks doc obligations",
  docTargets: ["docs/cloud.md", "docs/old.md"],
  ...overrides,
});

const baseArgs = () => ({
  predecessor: adoptedPredecessor(),
  floor: 1,
  input: validInput(),
  approval: OWNER_APPROVAL,
  time: TIME,
});

const replaceWrite = (
  writes: readonly SupersedeWrite[],
  key: string,
  fn: (value: Record<string, unknown>) => Record<string, unknown>,
): SupersedeWrite[] =>
  writes.map((write) =>
    write.key === key
      ? {
          key,
          value: fn(
            JSON.parse(canonicalJson(write.value)) as Record<string, unknown>,
          ) as unknown as SupersedeWrite["value"],
        }
      : write,
  );

function commandFrame(
  operation: string,
  events: readonly Record<string, unknown>[],
  result: unknown,
): Frame {
  const scope = {
    family: "command",
    principal: `sha256:${"b".repeat(64)}`,
    version: 2,
  };
  return {
    format: "forge-cloud-commit/3",
    sequence: 2,
    operation,
    time: TIME,
    events,
    outcome: {
      id: `c2:${"c".repeat(64)}`,
      fingerprint: canonicalJson({
        scope: { principal: scope.principal, version: 2 },
        input: `sha256:${"d".repeat(64)}`,
      }),
      scope,
      status: "ok",
      result,
      retryUntil: TIME + 86_400_000,
    },
  } as unknown as Frame;
}

test("accepted supersede transition matches local record shape, approval, and revision steps", () => {
  const args = baseArgs();
  const outcome = supersedeEffect(args);
  expect(outcome.ok).toBe(true);
  if (!outcome.ok) return;

  const { writes, result } = outcome.value;
  const targets = ["docs/old.md", "docs/cloud.md"];
  const oldKey = obligationKey(2, "docs/old.md");
  const cloudKey = obligationKey(2, "docs/cloud.md");

  expect(result).toEqual({
    status: "superseded",
    id: "ADR-002",
    revision: 1,
    predecessorId: "ADR-001",
    predecessorRevision: 3,
    docTargets: targets,
    obligations: [
      {
        key: oldKey,
        target: "docs/old.md",
        decisionId: "ADR-002",
        decisionRevision: 1,
        status: "pending",
      },
      {
        key: cloudKey,
        target: "docs/cloud.md",
        decisionId: "ADR-002",
        decisionRevision: 1,
        status: "pending",
      },
    ],
  });

  expect(writes).toEqual([
    { key: "decisions", value: { floor: 2 } },
    {
      key: "decision-1",
      value: {
        ...args.predecessor,
        revision: 3,
        status: "superseded",
        supersededBy: "ADR-002",
        updatedAt: AT,
      },
    },
    {
      key: "decision-2",
      value: {
        id: "ADR-002",
        number: 2,
        revision: 1,
        title: "Use v2 storage",
        text: "Atomic supersession storage",
        consequences: "Tracks doc obligations",
        status: "adopted",
        proposedAt: APPROVAL_AT,
        updatedAt: AT,
        approval: OWNER_APPROVAL,
        supersedes: "ADR-001",
        pendingDocTargets: targets,
      },
    },
    {
      key: oldKey,
      value: {
        decisionId: "ADR-002",
        decisionRevision: 1,
        target: "docs/old.md",
        status: "pending",
        supersedes: "ADR-001",
      },
    },
    {
      key: cloudKey,
      value: {
        decisionId: "ADR-002",
        decisionRevision: 1,
        target: "docs/cloud.md",
        status: "pending",
        supersedes: "ADR-001",
      },
    },
  ]);

  expect(validateSupersedeWrites({ ...args, writes })).toEqual({ ok: true });
}, 30_000);

test("refuses missing, already superseded, and proposed predecessors", () => {
  expect(supersedeEffect({ ...baseArgs(), predecessor: undefined })).toEqual({
    ok: false,
    code: "NOT_FOUND",
    message: "Decision ADR-001 was not found",
  });

  expect(
    supersedeEffect({
      ...baseArgs(),
      predecessor: adoptedPredecessor({
        status: "superseded",
        supersededBy: "ADR-002",
      }),
    }),
  ).toEqual({
    ok: false,
    code: "INPUT_CONFLICT",
    message: "Decision ADR-001 is superseded",
  });

  expect(
    supersedeEffect({
      ...baseArgs(),
      predecessor: adoptedPredecessor({ status: "proposed" }),
    }),
  ).toEqual({
    ok: false,
    code: "INPUT_CONFLICT",
    message: "Decision ADR-001 is proposed",
  });
}, 30_000);

test("refuses expected revision mismatch, floor below predecessor, id/number mismatch, and concurrent successor", () => {
  expect(
    supersedeEffect({
      ...baseArgs(),
      input: validInput({ expectRevision: 1 }),
    }),
  ).toEqual({
    ok: false,
    code: "REVISION_CONFLICT",
    message: "Decision ADR-001 revision is 2",
  });

  expect(
    supersedeEffect({
      ...baseArgs(),
      predecessor: adoptedPredecessor({ id: "ADR-002", number: 2 }),
      input: validInput({ id: "ADR-002" }),
      floor: 1,
    }),
  ).toEqual({
    ok: false,
    code: "INPUT_CONFLICT",
    message: "Predecessor ADR-002 number 2 exceeds floor 1",
  });

  expect(
    supersedeEffect({
      ...baseArgs(),
      predecessor: adoptedPredecessor({ id: "ADR-001", number: 2 }),
      floor: 2,
    }),
  ).toEqual({
    ok: false,
    code: "INPUT_CONFLICT",
    message: "Predecessor id ADR-001 does not match number 2",
  });

  expect(
    supersedeEffect({
      ...baseArgs(),
      existingSuccessor: { id: "ADR-002", number: 2 },
    }),
  ).toEqual({
    ok: false,
    code: "INPUT_CONFLICT",
    message: "Successor decision-2 already exists",
  });
}, 30_000);

test("refuses successor not in required adopted revision-1 state and tampered approval", () => {
  const args = baseArgs();
  const effect = supersedeEffect(args);
  if (!effect.ok) throw new Error("expected ok");

  const notAdopted = replaceWrite(effect.value.writes, "decision-2", (v) => ({
    ...v,
    status: "proposed",
  }));
  expect(validateSupersedeWrites({ ...args, writes: notAdopted })).toEqual({
    ok: false,
    reason: "successor must be adopted at revision 1",
  });

  const badRevision = replaceWrite(effect.value.writes, "decision-2", (v) => ({
    ...v,
    revision: 2,
  }));
  expect(validateSupersedeWrites({ ...args, writes: badRevision })).toEqual({
    ok: false,
    reason: "successor must be adopted at revision 1",
  });

  const tamperedApproval = replaceWrite(
    effect.value.writes,
    "decision-2",
    (v) => ({
      ...v,
      approval: { by: "agent", reason: "self-approved", at: APPROVAL_AT },
    }),
  );
  expect(
    validateSupersedeWrites({ ...args, writes: tamperedApproval }),
  ).toEqual({
    ok: false,
    reason: "successor approval does not match expected approval",
  });
}, 30_000);

test("refuses links naming another decision on predecessor, successor, or obligation", () => {
  const args = baseArgs();
  const effect = supersedeEffect(args);
  if (!effect.ok) throw new Error("expected ok");
  const cloudKey = obligationKey(2, "docs/cloud.md");

  expect(
    validateSupersedeWrites({
      ...args,
      writes: replaceWrite(effect.value.writes, "decision-1", (v) => ({
        ...v,
        supersededBy: "ADR-099",
      })),
    }),
  ).toEqual({
    ok: false,
    reason: "predecessor supersededBy must link to ADR-002",
  });

  expect(
    validateSupersedeWrites({
      ...args,
      writes: replaceWrite(effect.value.writes, "decision-2", (v) => ({
        ...v,
        supersedes: "ADR-099",
      })),
    }),
  ).toEqual({
    ok: false,
    reason: "successor supersedes must link to ADR-001",
  });

  expect(
    validateSupersedeWrites({
      ...args,
      writes: replaceWrite(effect.value.writes, cloudKey, (v) => ({
        ...v,
        decisionId: "ADR-099",
      })),
    }),
  ).toEqual({
    ok: false,
    reason: `obligation ${cloudKey} links another decision`,
  });

  expect(
    validateSupersedeWrites({
      ...args,
      writes: replaceWrite(effect.value.writes, cloudKey, (v) => ({
        ...v,
        supersedes: "ADR-099",
      })),
    }),
  ).toEqual({
    ok: false,
    reason: `obligation ${cloudKey} links another decision`,
  });
}, 30_000);

test("refuses partial, duplicate, and unexpected write sets", () => {
  const args = baseArgs();
  const effect = supersedeEffect(args);
  if (!effect.ok) throw new Error("expected ok");
  const { writes } = effect.value;

  for (const dropKey of [
    "decisions",
    "decision-1",
    "decision-2",
    obligationKey(2, "docs/cloud.md"),
  ]) {
    expect(
      validateSupersedeWrites({
        ...args,
        writes: writes.filter((write) => write.key !== dropKey),
      }),
    ).toEqual({
      ok: false,
      reason: `missing write key ${dropKey}`,
    });
  }

  expect(
    validateSupersedeWrites({
      ...args,
      writes: [...writes, { key: "note-1", value: { floor: 1 } }],
    }),
  ).toEqual({ ok: false, reason: "unexpected write key note-1" });

  expect(
    validateSupersedeWrites({ ...args, writes: [...writes, writes[0]!] }),
  ).toEqual({ ok: false, reason: "duplicate write key decisions" });
}, 30_000);

test("refuses any change to a predecessor field the transition does not own", () => {
  const args = baseArgs();
  const effect = supersedeEffect(args);
  if (!effect.ok) throw new Error("expected ok");

  for (const patch of [
    { title: "Tampered title" },
    { text: "Tampered body" },
    { premises: ["Injected premise"] },
    { proposedAt: AT },
  ]) {
    expect(
      validateSupersedeWrites({
        ...args,
        writes: replaceWrite(effect.value.writes, "decision-1", (v) => ({
          ...v,
          ...patch,
        })),
      }),
    ).toEqual({
      ok: false,
      reason: "predecessor changed a field outside the transition",
    });
  }
}, 30_000);

test("validateSupersedeInput rejects self-asserted approval or project fields", () => {
  expect(
    validateSupersedeInput({
      ...validInput(),
      approval: { by: "owner", quote: "ok" },
    }),
  ).toBeUndefined();
  expect(
    validateSupersedeInput({ ...validInput(), project: "proj-b" }),
  ).toBeUndefined();
  expect(validateSupersedeInput(validInput())).toBeDefined();
}, 30_000);

test("doc targets are checked in their normalized spelling", () => {
  expect(
    validateSupersedeInput(validInput({ docTargets: ["./C:/docs.md"] })),
  ).toBeUndefined();
  expect(
    supersedeEffect({
      ...baseArgs(),
      input: validInput({ docTargets: ["./C:/docs.md"] }),
    }),
  ).toMatchObject({ ok: false, code: "INPUT_INVALID" });
  expect(
    validateSupersedeInput(validInput({ docTargets: ["docs/./cloud.md"] }))
      ?.docTargets,
  ).toEqual(["docs/cloud.md"]);
}, 30_000);

test("refuses an exhausted decision number or revision and accepts the last safe one", () => {
  const max = Number.MAX_SAFE_INTEGER;
  const atRevision = (revision: number) => ({
    ...baseArgs(),
    predecessor: adoptedPredecessor({ revision }),
    input: validInput({ expectRevision: revision }),
  });
  for (const args of [{ ...baseArgs(), floor: max }, atRevision(max)]) {
    expect(supersedeEffect(args)).toMatchObject({
      ok: false,
      code: "INPUT_CONFLICT",
    });
    expect(validateSupersedeWrites({ ...args, writes: [] }).ok).toBe(false);
  }
  expect(supersedeEffect({ ...baseArgs(), floor: max - 1 }).ok).toBe(true);
  expect(supersedeEffect(atRevision(max - 1)).ok).toBe(true);
}, 30_000);

test("changing a returned write cannot change the state it is checked against", () => {
  const args = { ...baseArgs(), approval: { ...OWNER_APPROVAL } };
  const before = canonicalJson(args);
  for (const [key, change] of [
    [
      "decision-1",
      (value: SupersedeDecisionValue) =>
        (value.premises as string[]).push("Injected"),
    ],
    [
      "decision-2",
      (value: SupersedeDecisionValue) =>
        Object.assign(value.approval!, { quote: "Injected" }),
    ],
  ] as const) {
    const effect = supersedeEffect(args);
    if (!effect.ok) throw new Error("expected ok");
    const { writes } = effect.value;
    change(
      writes.find((write) => write.key === key)!
        .value as SupersedeDecisionValue,
    );
    expect(canonicalJson(args)).toBe(before);
    expect(validateSupersedeWrites({ ...args, writes }).ok).toBe(false);
  }
}, 30_000);

test("hosted writer accepts decision.propose control and refuses decision.supersede built with real effect", () => {
  const slots = new Map<string, unknown>([
    ["decisions", { floor: 1 }],
    ["decision-1", adoptedPredecessor()],
  ]);
  const snapshot = canonicalJson([...slots.entries()]);
  const load = (collection: string, key: string) =>
    collection === "memory" ? slots.get(key) : undefined;

  const proposeEffect = decisionEffect({
    title: "Control decision",
    text: "Control body",
    number: 2,
    time: TIME,
  });
  const controlFrame = commandFrame(
    "decision.propose",
    proposeEffect.events,
    proposeEffect.result,
  );
  expect(
    authorityFault(controlFrame as unknown as Record<string, unknown>),
  ).toBeUndefined();
  expect(
    verifyRecordFrame(
      controlFrame,
      0,
      () => undefined,
      () => new Error("REFUSED"),
      load,
    ).result,
  ).toEqual(proposeEffect.result);

  const effect = supersedeEffect(baseArgs());
  if (!effect.ok) throw new Error("expected ok");
  const supersedeFrame = commandFrame(
    "decision.supersede",
    effect.value.writes as unknown as Record<string, unknown>[],
    effect.value.result,
  );
  expect(
    authorityFault(supersedeFrame as unknown as Record<string, unknown>),
  ).toBe("outcome scope");
  expect(
    verifyRecordFrame(
      supersedeFrame,
      0,
      () => undefined,
      () => new Error("REFUSED"),
      load,
    ),
  ).toEqual({ floor: 0, changes: [], comments: [], result: undefined });
  expect(canonicalJson([...slots.entries()])).toBe(snapshot);
  expect(MEMORY_TOOLS.some((tool) => tool.name === "decision_supersede")).toBe(
    false,
  );
  expect(AGENT_MCP_TOOLS.has("decision_supersede")).toBe(false);
}, 30_000);
