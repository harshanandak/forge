import { expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  evaluatePolicy,
  INPUT_INVALID,
  MAX_COOLDOWN_MS,
  type PolicyCooldown,
} from "../../../src/blocks/policy/cooldown.ts";
import {
  POLICY_NAMESPACE,
  policyCooldowns,
} from "../../../src/blocks/policy/store.ts";
import type { StateOwner } from "../../../src/core/state/index.ts";
import type { Actor, StateRecord } from "../../../src/generated/types.ts";

setDefaultTimeout(30_000);

const NOW = 1_700_000_000_000;
const PROJECT = "project-alpha";
const ACTOR: Actor = { kind: "human", id: "owner" };
const VALID_DIGEST = `sha256:${"b".repeat(64)}`;

interface FakeStore {
  readonly owner: Pick<StateOwner, "get" | "put" | "list">;
  readonly records: Map<string, StateRecord>;
  readonly puts: number[];
}

function createFakeStore(): FakeStore {
  const records = new Map<string, StateRecord>();
  const puts: number[] = [];
  const keyOf = (namespace: string, key: string) => `${namespace}\0${key}`;
  const owner: Pick<StateOwner, "get" | "put" | "list"> = {
    get(namespace, key) {
      return records.get(keyOf(namespace, key));
    },
    put(namespace, key, value, actor, options) {
      const fullKey = keyOf(namespace, key);
      const existing = records.get(fullKey);
      const currentRev = existing?.revision ?? 0;
      if (currentRev !== options.expectRevision)
        throw new Error(`REVISION_CONFLICT: ${currentRev}`);
      const record: StateRecord = {
        namespace,
        key,
        value,
        revision: currentRev + 1,
        updatedAt: new Date(NOW).toISOString(),
        updatedBy: actor,
      };
      records.set(fullKey, record);
      puts.push(record.revision);
      return record;
    },
    list(namespace, prefix = "") {
      const match = `${namespace}\0${prefix}`;
      const rows: StateRecord[] = [];
      for (const [fullKey, record] of records) {
        if (fullKey.startsWith(match)) rows.push(record);
      }
      return rows;
    },
  };
  return { owner, records, puts };
}

test("cool stores an additive cooldown record and returns a receipt with returnsAt", () => {
  const fake = createFakeStore();
  let clock = NOW;
  const store = policyCooldowns(fake.owner, PROJECT, () => clock);

  const first = store.cool("rule.alpha", "30m", ACTOR);
  expect(first.action).toBe("cool");
  expect(first.changed.scope).toBe("rule.alpha");
  expect(first.changed.startedAt).toBe(NOW);
  expect(first.changed.expiresAt).toBe(NOW + 30 * 60 * 1000);
  expect(first.changed.actor).toBe("owner");
  expect(first.changed.locked).toBe(false);
  expect(first.changed.diffDigest).toBe(
    `sha256:${createHash("sha256")
      .update(
        JSON.stringify({
          project: PROJECT,
          scope: "rule.alpha",
          durationMs: 30 * 60 * 1000,
          actor: "owner",
        }),
      )
      .digest("hex")}`,
  );
  expect(first.returnsAt).toBe(new Date(NOW + 30 * 60 * 1000).toISOString());

  clock = NOW + 1000;
  const second = store.cool("rule.beta", "1h", ACTOR);
  expect(second.changed.diffDigest).toBe(
    `sha256:${createHash("sha256")
      .update(
        JSON.stringify({
          project: PROJECT,
          scope: "rule.beta",
          durationMs: 60 * 60 * 1000,
          actor: "owner",
        }),
      )
      .digest("hex")}`,
  );
  expect(fake.records.size).toBe(2);
  expect(
    [...fake.records.keys()].every((k) =>
      k.startsWith(`${POLICY_NAMESPACE}\0cooldown/${PROJECT}/`),
    ),
  ).toBe(true);
});

test("cool rejects duration above 24 hours or invalid scope without writing", () => {
  const fake = createFakeStore();
  const store = policyCooldowns(fake.owner, PROJECT, () => NOW);

  expect(() => store.cool("rule.alpha", "25h", ACTOR)).toThrow();
  expect(() => store.cool("BAD SCOPE", "1h", ACTOR)).toThrow();
  expect(fake.puts).toEqual([]);
  expect(fake.records.size).toBe(0);
});

test("lock ends every cooldown immediately during an active cooldown and evaluator denies", () => {
  const fake = createFakeStore();
  let clock = NOW;
  const store = policyCooldowns(fake.owner, PROJECT, () => clock);

  const created = store.cool("rule.alpha", "2h", ACTOR).changed;
  const beforeLock = evaluatePolicy({
    scope: "rule.alpha",
    now: NOW + 1000,
    knownRules: ["rule.alpha"],
    cooldowns: store.show().cooldowns,
  });
  expect(beforeLock.decision).toBe("allow");

  clock = NOW + 60_000;
  const receipt = store.lock(ACTOR);
  expect(receipt.action).toBe("lock");
  expect(receipt.count).toBe(1);
  expect(receipt.changed).toHaveLength(1);
  expect(receipt.changed[0]?.id).toBe(created.id);
  expect(receipt.changed[0]?.locked).toBe(true);
  expect("returnsAt" in receipt).toBe(false);

  const shown = store.show();
  expect(shown.active).toEqual([]);
  expect(shown.cooldowns[0]?.locked).toBe(true);

  const afterLock = evaluatePolicy({
    scope: "rule.alpha",
    now: clock,
    knownRules: ["rule.alpha"],
    cooldowns: shown.cooldowns,
  });
  expect(afterLock.decision).toBe("deny");

  const secondLock = store.lock(ACTOR);
  expect(secondLock.count).toBe(0);
  expect(secondLock.changed).toEqual([]);
});

test("lock also locks clock-skewed records so they cannot activate later", () => {
  const fake = createFakeStore();
  let clock = NOW + 10_000;
  const store = policyCooldowns(fake.owner, PROJECT, () => clock);
  const created = store.cool("rule.alpha", "1h", ACTOR).changed;

  clock = NOW;
  expect(store.show().active).toEqual([]);
  const receipt = store.lock(ACTOR);
  expect(receipt.count).toBe(1);
  expect(receipt.changed[0]?.id).toBe(created.id);

  clock = NOW + 20_000;
  expect(store.show().active).toEqual([]);
});

test("show does not write and separates active from expired cooldowns", () => {
  const fake = createFakeStore();
  let clock = NOW;
  const store = policyCooldowns(fake.owner, PROJECT, () => clock);
  expect(store.show()).toEqual({ now: NOW, active: [], cooldowns: [] });
  expect(fake.puts).toEqual([]);

  const emptyStore = policyCooldowns(undefined, PROJECT, () => NOW);
  expect(emptyStore.show()).toEqual({ now: NOW, active: [], cooldowns: [] });
  expect(emptyStore.lock(ACTOR)).toEqual({
    action: "lock",
    lockedAt: new Date(NOW).toISOString(),
    changed: [],
    count: 0,
  });

  store.cool("rule.alpha", "1m", ACTOR);
  const putsAfterCool = fake.puts.length;
  clock = NOW + 60_000;
  const shown = store.show();
  expect(shown.active).toEqual([]);
  expect(shown.cooldowns).toHaveLength(1);
  expect(fake.puts).toHaveLength(putsAfterCool);
});

test("show and lock fail closed with INPUT_INVALID when a stored record is malformed", () => {
  const fake = createFakeStore();
  const store = policyCooldowns(fake.owner, PROJECT, () => NOW);
  const malformed: PolicyCooldown & { extra: boolean } = {
    id: "cd-bad",
    scope: "rule.alpha",
    startedAt: NOW,
    expiresAt: NOW + MAX_COOLDOWN_MS,
    actor: "owner",
    diffDigest: VALID_DIGEST,
    locked: false,
    extra: true,
  };
  fake.owner.put(
    POLICY_NAMESPACE,
    `cooldown/${PROJECT}/cd-bad`,
    malformed,
    ACTOR,
    { expectRevision: 0 },
  );

  for (const run of [() => store.show(), () => store.lock(ACTOR)]) {
    let caught: unknown;
    try {
      run();
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      error: { code: INPUT_INVALID, retry: "never" },
    });
  }
});

test("unreadable state owner errors propagate instead of returning empty", () => {
  const broken: Pick<StateOwner, "get" | "put" | "list"> = {
    get() {
      throw new Error("store unreadable");
    },
    put() {
      throw new Error("store unreadable");
    },
    list() {
      throw new Error("store unreadable");
    },
  };
  const store = policyCooldowns(broken, PROJECT, () => NOW);
  expect(() => store.show()).toThrow("store unreadable");
  expect(() => store.lock(ACTOR)).toThrow("store unreadable");
});

test("cool requires a writable state owner", () => {
  expect(() =>
    policyCooldowns(undefined, PROJECT).cool("rule.alpha", "1h", ACTOR),
  ).toThrow("Policy state is unavailable");
});

test("lock uses the current revision even after a record was updated", () => {
  const { owner } = createFakeStore();
  const store = policyCooldowns(owner, PROJECT, () => NOW);
  const record = store.cool("rule.alpha", "1h", ACTOR).changed;
  owner.put(
    POLICY_NAMESPACE,
    `cooldown/${PROJECT}/${record.id}`,
    record,
    ACTOR,
    { expectRevision: 1 },
  );
  expect(store.lock(ACTOR).count).toBe(1);
});
