import { expect, setDefaultTimeout, test } from "bun:test";
import {
  createPolicyDenial,
  evaluatePolicy,
  HARD_POLICY_DENY,
  INPUT_INVALID,
  isCooldownActive,
  MAX_COOLDOWN_MS,
  parseCooldownDurationMs,
  validateCooldown,
  type PolicyCooldown,
} from "../../../src/blocks/policy/cooldown.ts";

setDefaultTimeout(30_000);

const STARTED_AT = 1_700_000_000_000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const VALID_DIGEST = `sha256:${"a".repeat(64)}`;
const KNOWN_RULES = ["rule.alpha", "rule.beta", "rule.hard"] as const;

function makeCooldown(overrides: Partial<PolicyCooldown> = {}): PolicyCooldown {
  return {
    id: "cd-1",
    scope: "rule.alpha",
    startedAt: STARTED_AT,
    expiresAt: STARTED_AT + ONE_HOUR_MS,
    actor: "owner",
    diffDigest: VALID_DIGEST,
    locked: false,
    ...overrides,
  };
}

test("cooldown allows at startedAt and one millisecond before expiresAt, then denies at exact expiresAt", () => {
  const cooldown = makeCooldown();
  expect(isCooldownActive(cooldown, STARTED_AT)).toBe(true);
  expect(isCooldownActive(cooldown, cooldown.expiresAt - 1)).toBe(true);
  expect(isCooldownActive(cooldown, cooldown.expiresAt)).toBe(false);

  const atStart = evaluatePolicy({
    scope: "rule.alpha",
    now: STARTED_AT,
    knownRules: KNOWN_RULES,
    cooldowns: [cooldown],
  });
  expect(atStart.decision).toBe("allow");
  expect(atStart.activeCooldown).toEqual(cooldown);

  const lastMs = evaluatePolicy({
    scope: "rule.alpha",
    now: cooldown.expiresAt - 1,
    knownRules: KNOWN_RULES,
    cooldowns: [cooldown],
  });
  expect(lastMs.decision).toBe("allow");
  expect(lastMs.activeCooldown).toEqual(cooldown);

  const atExpiry = evaluatePolicy({
    scope: "rule.alpha",
    now: cooldown.expiresAt,
    knownRules: KNOWN_RULES,
    cooldowns: [cooldown],
  });
  expect(atExpiry.decision).toBe("deny");
  expect(atExpiry.activeCooldown).toBeUndefined();
});

test("cooldown enforces the 24-hour cap at the exact millisecond", () => {
  const atCap = makeCooldown({ expiresAt: STARTED_AT + MAX_COOLDOWN_MS });
  expect(validateCooldown(atCap).ok).toBe(true);
  expect(
    evaluatePolicy({
      scope: "rule.alpha",
      now: STARTED_AT,
      knownRules: KNOWN_RULES,
      cooldowns: [atCap],
    }).decision,
  ).toBe("allow");

  const overCap = makeCooldown({ expiresAt: STARTED_AT + MAX_COOLDOWN_MS + 1 });
  expect(validateCooldown(overCap).ok).toBe(false);
  const denied = evaluatePolicy({
    scope: "rule.alpha",
    now: STARTED_AT,
    knownRules: KNOWN_RULES,
    cooldowns: [overCap],
  });
  expect(denied.decision).toBe("deny");
  expect(denied.code).toBe(INPUT_INVALID);
  expect(denied.activeCooldown).toBeUndefined();

  expect(parseCooldownDurationMs("24h")).toBe(MAX_COOLDOWN_MS);
  expect(parseCooldownDurationMs("1d")).toBe(MAX_COOLDOWN_MS);
  expect(parseCooldownDurationMs("86400s")).toBe(MAX_COOLDOWN_MS);
  expect(parseCooldownDurationMs("86400000ms")).toBe(MAX_COOLDOWN_MS);
  expect(() => parseCooldownDurationMs("86400001ms")).toThrow();
  expect(() => parseCooldownDurationMs("25h")).toThrow();
  expect(() => parseCooldownDurationMs("2d")).toThrow();
});

test("clock going backwards before startedAt counts as not active and denies", () => {
  const cooldown = makeCooldown();
  expect(isCooldownActive(cooldown, STARTED_AT - 1)).toBe(false);
  expect(isCooldownActive(cooldown, 0)).toBe(false);

  const backwards = evaluatePolicy({
    scope: "rule.alpha",
    now: STARTED_AT - 1,
    knownRules: KNOWN_RULES,
    cooldowns: [cooldown],
  });
  expect(backwards.decision).toBe("deny");
  expect(backwards.activeCooldown).toBeUndefined();
});

test("hard-deny rule wins over an active cooldown", () => {
  const cooldown = makeCooldown({ scope: "rule.hard" });
  const result = evaluatePolicy(
    {
      scope: "rule.hard",
      now: STARTED_AT + 1000,
      knownRules: KNOWN_RULES,
      cooldowns: [cooldown],
    },
    ["rule.hard"],
  );
  expect(result.decision).toBe("deny");
  expect(result.matchedHardDeny).toBe("rule.hard");
  expect(result.code).toBe(HARD_POLICY_DENY);
  expect(result.activeCooldown).toBeUndefined();
});

test("hard-deny rule wins over repo config relaxedRules", () => {
  const relaxedAllowed = evaluatePolicy(
    {
      scope: "rule.alpha",
      now: STARTED_AT,
      knownRules: KNOWN_RULES,
      repoConfig: { relaxedRules: ["rule.alpha"] },
    },
    ["rule.hard"],
  );
  expect(relaxedAllowed.decision).toBe("allow");

  const hardDenied = evaluatePolicy(
    {
      scope: "rule.hard",
      now: STARTED_AT,
      knownRules: KNOWN_RULES,
      repoConfig: { relaxedRules: ["rule.hard"] },
    },
    ["rule.hard"],
  );
  expect(hardDenied.decision).toBe("deny");
  expect(hardDenied.matchedHardDeny).toBe("rule.hard");
  expect(hardDenied.code).toBe(HARD_POLICY_DENY);
});

test("caller input and repo config cannot pass hard-deny overrides", () => {
  const fromCaller = evaluatePolicy(
    {
      scope: "rule.hard",
      now: STARTED_AT,
      knownRules: KNOWN_RULES,
      hardDenyRules: [],
    },
    ["rule.hard"],
  );
  expect(fromCaller.decision).toBe("deny");
  expect(fromCaller.code).toBe(INPUT_INVALID);

  const fromRepo = evaluatePolicy(
    {
      scope: "rule.hard",
      now: STARTED_AT,
      knownRules: KNOWN_RULES,
      repoConfig: { disabledHardDenyRules: ["rule.hard"] },
    },
    ["rule.hard"],
  );
  expect(fromRepo.decision).toBe("deny");
  expect(fromRepo.code).toBe(INPUT_INVALID);
});

test("locked cooldown denies even when clock is within startedAt and expiresAt", () => {
  const locked = makeCooldown({ locked: true });
  expect(isCooldownActive(locked, STARTED_AT + 1000)).toBe(false);
  const result = evaluatePolicy({
    scope: "rule.alpha",
    now: STARTED_AT + 1000,
    knownRules: KNOWN_RULES,
    cooldowns: [locked],
  });
  expect(result.decision).toBe("deny");
  expect(result.activeCooldown).toBeUndefined();
});

test("unknown rule denies with INPUT_INVALID", () => {
  const unknownScope = evaluatePolicy({
    scope: "rule.missing",
    now: STARTED_AT,
    knownRules: KNOWN_RULES,
  });
  expect(unknownScope.decision).toBe("deny");
  expect(unknownScope.code).toBe(INPUT_INVALID);

  const unknownInRepo = evaluatePolicy({
    scope: "rule.alpha",
    now: STARTED_AT,
    knownRules: KNOWN_RULES,
    repoConfig: { relaxedRules: ["rule.missing"] },
  });
  expect(unknownInRepo.decision).toBe("deny");
  expect(unknownInRepo.code).toBe(INPUT_INVALID);
});

test("an expired cooldown record for an unknown rule does not change the answer for another rule", () => {
  const expiredUnknown = makeCooldown({
    id: "cd-unknown-expired",
    scope: "rule.removed",
    startedAt: STARTED_AT,
    expiresAt: STARTED_AT + 1000,
    locked: false,
  });
  const activeAlpha = makeCooldown({
    id: "cd-alpha",
    scope: "rule.alpha",
    startedAt: STARTED_AT,
    expiresAt: STARTED_AT + ONE_HOUR_MS,
  });
  const withoutAlpha = evaluatePolicy({
    scope: "rule.alpha",
    now: STARTED_AT + 1000,
    knownRules: KNOWN_RULES,
    cooldowns: [expiredUnknown],
  });
  expect(withoutAlpha).toEqual({ decision: "deny" });

  const withAlpha = evaluatePolicy({
    scope: "rule.alpha",
    now: STARTED_AT + 1000,
    knownRules: KNOWN_RULES,
    cooldowns: [expiredUnknown, activeAlpha],
  });
  expect(withAlpha.decision).toBe("allow");
  expect(withAlpha.activeCooldown).toEqual(activeAlpha);
});

test("a locked cooldown record for an unknown rule does not change the answer for another rule", () => {
  const lockedUnknown = makeCooldown({
    id: "cd-unknown-locked",
    scope: "rule.removed",
    startedAt: STARTED_AT,
    expiresAt: STARTED_AT + ONE_HOUR_MS,
    locked: true,
  });
  const activeAlpha = makeCooldown({
    id: "cd-alpha",
    scope: "rule.alpha",
    startedAt: STARTED_AT,
    expiresAt: STARTED_AT + ONE_HOUR_MS,
  });
  const withoutAlpha = evaluatePolicy({
    scope: "rule.alpha",
    now: STARTED_AT + 1000,
    knownRules: KNOWN_RULES,
    cooldowns: [lockedUnknown],
  });
  expect(withoutAlpha).toEqual({ decision: "deny" });

  const withAlpha = evaluatePolicy({
    scope: "rule.alpha",
    now: STARTED_AT + 1000,
    knownRules: KNOWN_RULES,
    cooldowns: [lockedUnknown, activeAlpha],
  });
  expect(withAlpha.decision).toBe("allow");
  expect(withAlpha.activeCooldown).toEqual(activeAlpha);
});

test("an active cooldown record for an unknown rule does not change the answer for another rule", () => {
  const activeUnknown = makeCooldown({
    id: "cd-unknown-active",
    scope: "rule.removed",
    startedAt: STARTED_AT,
    expiresAt: STARTED_AT + ONE_HOUR_MS,
    locked: false,
  });
  const activeAlpha = makeCooldown({
    id: "cd-alpha",
    scope: "rule.alpha",
    startedAt: STARTED_AT,
    expiresAt: STARTED_AT + ONE_HOUR_MS,
  });
  const withoutAlpha = evaluatePolicy({
    scope: "rule.alpha",
    now: STARTED_AT + 1000,
    knownRules: KNOWN_RULES,
    cooldowns: [activeUnknown],
  });
  expect(withoutAlpha).toEqual({ decision: "deny" });

  const withAlpha = evaluatePolicy({
    scope: "rule.alpha",
    now: STARTED_AT + 1000,
    knownRules: KNOWN_RULES,
    cooldowns: [activeUnknown, activeAlpha],
  });
  expect(withAlpha.decision).toBe("allow");
  expect(withAlpha.activeCooldown).toEqual(activeAlpha);
});

test("unknown field in evaluation input, repo config, or cooldown record denies", () => {
  const badInput = evaluatePolicy({
    scope: "rule.alpha",
    now: STARTED_AT,
    knownRules: KNOWN_RULES,
    extra: true,
  });
  expect(badInput.decision).toBe("deny");
  expect(badInput.code).toBe(INPUT_INVALID);

  const badRepo = evaluatePolicy({
    scope: "rule.alpha",
    now: STARTED_AT,
    knownRules: KNOWN_RULES,
    repoConfig: { relaxedRules: [], extra: true },
  });
  expect(badRepo.decision).toBe("deny");
  expect(badRepo.code).toBe(INPUT_INVALID);

  const badRecord = { ...makeCooldown(), extra: "nope" };
  expect(validateCooldown(badRecord).ok).toBe(false);
  const denied = evaluatePolicy({
    scope: "rule.alpha",
    now: STARTED_AT,
    knownRules: KNOWN_RULES,
    cooldowns: [badRecord],
  });
  expect(denied.decision).toBe("deny");
  expect(denied.code).toBe(INPUT_INVALID);
});

test("malformed cooldown record missing any required field denies", () => {
  const fields: readonly (keyof PolicyCooldown)[] = [
    "id",
    "scope",
    "startedAt",
    "expiresAt",
    "actor",
    "diffDigest",
    "locked",
  ];
  for (const field of fields) {
    const partial: Record<string, unknown> = { ...makeCooldown() };
    delete partial[field];
    expect(validateCooldown(partial).ok).toBe(false);
    const result = evaluatePolicy({
      scope: "rule.alpha",
      now: STARTED_AT,
      knownRules: KNOWN_RULES,
      cooldowns: [partial],
    });
    expect(result.decision).toBe("deny");
    expect(result.code).toBe(INPUT_INVALID);
  }
});

test("malformed cooldown record field values and non-objects deny", () => {
  const malformed: readonly unknown[] = [
    null,
    "string",
    [],
    makeCooldown({ id: "" }),
    makeCooldown({ id: "bad id" }),
    makeCooldown({ scope: "" }),
    makeCooldown({ scope: "BAD_SCOPE" }),
    makeCooldown({ startedAt: -1 }),
    makeCooldown({ startedAt: 1.5 }),
    makeCooldown({ startedAt: Number.NaN }),
    makeCooldown({ expiresAt: STARTED_AT }),
    makeCooldown({ expiresAt: STARTED_AT - 1 }),
    makeCooldown({ expiresAt: Number.POSITIVE_INFINITY }),
    makeCooldown({ actor: "" }),
    makeCooldown({ actor: "owner\nspoof" }),
    makeCooldown({ diffDigest: "sha256:short" }),
    makeCooldown({ diffDigest: "md5:" + "a".repeat(32) }),
    { ...makeCooldown(), locked: "false" },
  ];
  for (const record of malformed) {
    expect(validateCooldown(record).ok).toBe(false);
    const result = evaluatePolicy({
      scope: "rule.alpha",
      now: STARTED_AT,
      knownRules: KNOWN_RULES,
      cooldowns: [record],
    });
    expect(result.decision).toBe("deny");
    expect(result.code).toBe(INPUT_INVALID);
  }
});

test("unreadable store denies with INPUT_INVALID", () => {
  const result = evaluatePolicy({
    scope: "rule.alpha",
    now: STARTED_AT,
    knownRules: KNOWN_RULES,
    cooldowns: [makeCooldown()],
    storeReadable: false,
  });
  expect(result.decision).toBe("deny");
  expect(result.code).toBe(INPUT_INVALID);
});

test("non-array cooldowns and malformed hardDenyRules deny with INPUT_INVALID", () => {
  const badCooldowns = evaluatePolicy({
    scope: "rule.alpha",
    now: STARTED_AT,
    knownRules: KNOWN_RULES,
    cooldowns: "corrupt",
  });
  expect(badCooldowns.decision).toBe("deny");
  expect(badCooldowns.code).toBe(INPUT_INVALID);

  const badHardDeny = evaluatePolicy(
    {
      scope: "rule.alpha",
      now: STARTED_AT,
      knownRules: KNOWN_RULES,
      cooldowns: [makeCooldown()],
    },
    ["INVALID RULE"],
  );
  expect(badHardDeny.decision).toBe("deny");
  expect(badHardDeny.code).toBe(INPUT_INVALID);
});

test("malformed record for another scope still denies evaluation", () => {
  const result = evaluatePolicy({
    scope: "rule.alpha",
    now: STARTED_AT,
    knownRules: KNOWN_RULES,
    cooldowns: [
      makeCooldown(),
      { ...makeCooldown({ scope: "rule.beta" }), id: "" },
    ],
  });
  expect(result.decision).toBe("deny");
  expect(result.code).toBe(INPUT_INVALID);
});

test("invalid duration strings fail with INPUT_INVALID and retry never", () => {
  for (const raw of [
    "",
    "0s",
    "-5m",
    "1.5h",
    "05m",
    "10w",
    " 5m",
    "5m ",
    "99999999999999999999ms",
  ]) {
    let caught: unknown;
    try {
      parseCooldownDurationMs(raw);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeDefined();
    expect(caught).toMatchObject({
      error: { code: INPUT_INVALID, retry: "never" },
    });
  }
});

test("createPolicyDenial returns non-retryable ForgeFailure for HARD_POLICY_DENY and INPUT_INVALID", () => {
  const hard = createPolicyDenial({
    decision: "deny",
    matchedHardDeny: "rule.hard",
    code: HARD_POLICY_DENY,
    reason: "hard denied",
  });
  expect(hard.error.code).toBe(HARD_POLICY_DENY);
  expect(hard.error.retry).toBe("never");

  const invalid = createPolicyDenial({
    decision: "deny",
    code: INPUT_INVALID,
    reason: "bad input",
  });
  expect(invalid.error.code).toBe(INPUT_INVALID);
  expect(invalid.error.retry).toBe("never");
});

test("multiple active cooldowns select the latest expiring record deterministically and ignore other scopes", () => {
  const shorter = makeCooldown({
    id: "cd-short",
    expiresAt: STARTED_AT + 1000,
  });
  const longer = makeCooldown({
    id: "cd-long",
    expiresAt: STARTED_AT + 5000,
  });
  const other = makeCooldown({
    id: "cd-other",
    scope: "rule.beta",
    expiresAt: STARTED_AT + 9000,
  });
  const result = evaluatePolicy({
    scope: "rule.alpha",
    now: STARTED_AT,
    knownRules: KNOWN_RULES,
    cooldowns: [shorter, other, longer],
  });
  expect(result.decision).toBe("allow");
  expect(result.activeCooldown).toEqual(longer);

  const missingOther = evaluatePolicy({
    scope: "rule.alpha",
    now: STARTED_AT,
    knownRules: KNOWN_RULES,
    cooldowns: [other],
  });
  expect(missingOther.decision).toBe("deny");
  expect(missingOther.activeCooldown).toBeUndefined();
});

test("a malformed removed rule record denies even after an active match", () => {
  const result = evaluatePolicy({
    scope: "rule.alpha",
    now: STARTED_AT,
    knownRules: KNOWN_RULES,
    cooldowns: [
      makeCooldown(),
      makeCooldown({
        id: "cd-2",
        scope: "rule.removed",
        expiresAt: STARTED_AT,
      }),
    ],
  });
  expect(result.decision).toBe("deny");
  expect(result.code).toBe(INPUT_INVALID);
  expect(result.activeCooldown).toBeUndefined();
});
