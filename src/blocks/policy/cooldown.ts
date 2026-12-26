import { ForgeFailure } from "../../contract/failure.ts";

export const MAX_COOLDOWN_MS: number = 24 * 60 * 60 * 1000;
export const HARD_POLICY_DENY = "HARD_POLICY_DENY" as const;
export const INPUT_INVALID = "INPUT_INVALID" as const;

export type PolicyErrorCode = typeof HARD_POLICY_DENY | typeof INPUT_INVALID;

export interface PolicyCooldown {
  readonly id: string;
  readonly scope: string;
  readonly startedAt: number;
  readonly expiresAt: number;
  readonly actor: string;
  readonly diffDigest: string;
  readonly locked: boolean;
}

export interface PolicyEvaluation {
  readonly decision: "allow" | "deny";
  readonly matchedHardDeny?: string;
  readonly activeCooldown?: PolicyCooldown;
  readonly code?: PolicyErrorCode;
  readonly reason?: string;
}

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

const RULE_PATTERN = /^[a-z][a-z0-9._:/-]{0,127}$/;
const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const DURATION_PATTERN = /^([1-9]\d*)(ms|s|m|h|d)$/;

const COOLDOWN_KEYS: readonly (keyof PolicyCooldown)[] = [
  "id",
  "scope",
  "startedAt",
  "expiresAt",
  "actor",
  "diffDigest",
  "locked",
];
const COOLDOWN_KEY_SET: ReadonlySet<string> = new Set<string>(COOLDOWN_KEYS);
const EVALUATION_KEY_SET: ReadonlySet<string> = new Set<string>([
  "scope",
  "now",
  "knownRules",
  "repoConfig",
  "cooldowns",
  "storeReadable",
]);
const REPO_CONFIG_KEY_SET: ReadonlySet<string> = new Set<string>([
  "relaxedRules",
]);
const DURATION_UNITS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): boolean {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isRule(value: unknown): value is string {
  return typeof value === "string" && RULE_PATTERN.test(value);
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isSafeText(value: unknown, maxLength: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLength &&
    !hasControlChar(value)
  );
}

function denyInvalid(reason: string): PolicyEvaluation {
  return { decision: "deny", code: INPUT_INVALID, reason };
}

function parseRuleList(
  value: unknown,
  label: string,
): ValidationResult<ReadonlySet<string>> {
  if (!Array.isArray(value))
    return { ok: false, reason: `${label} must be an array of rule names` };
  const rules = new Set<string>();
  for (const entry of value) {
    if (!isRule(entry))
      return { ok: false, reason: `${label} contains an invalid rule name` };
    rules.add(entry);
  }
  return { ok: true, value: rules };
}

export function validateCooldown(
  raw: unknown,
): ValidationResult<PolicyCooldown> {
  if (!isPlainObject(raw))
    return { ok: false, reason: "cooldown record must be a plain object" };
  if (!hasOnlyKeys(raw, COOLDOWN_KEY_SET))
    return {
      ok: false,
      reason: "cooldown record contains an unknown field",
    };
  for (const key of COOLDOWN_KEYS) {
    if (!Object.hasOwn(raw, key))
      return { ok: false, reason: `cooldown record is missing ${key}` };
  }
  const { id, scope, startedAt, expiresAt, actor, diffDigest, locked } = raw;
  if (!isSafeText(id, 128) || /\s/.test(id))
    return { ok: false, reason: "cooldown id is malformed" };
  if (!isRule(scope))
    return { ok: false, reason: "cooldown scope is malformed" };
  if (!isTimestamp(startedAt))
    return { ok: false, reason: "cooldown startedAt is malformed" };
  if (!isTimestamp(expiresAt))
    return { ok: false, reason: "cooldown expiresAt is malformed" };
  if (expiresAt <= startedAt)
    return { ok: false, reason: "cooldown expiresAt must be after startedAt" };
  if (expiresAt - startedAt > MAX_COOLDOWN_MS)
    return {
      ok: false,
      reason: "cooldown duration exceeds the 24-hour cap",
    };
  if (!isSafeText(actor, 256))
    return { ok: false, reason: "cooldown actor is malformed" };
  if (typeof diffDigest !== "string" || !DIGEST_PATTERN.test(diffDigest))
    return { ok: false, reason: "cooldown diffDigest is malformed" };
  if (typeof locked !== "boolean")
    return { ok: false, reason: "cooldown locked must be a boolean" };
  return {
    ok: true,
    value: Object.freeze({
      id,
      scope,
      startedAt,
      expiresAt,
      actor,
      diffDigest,
      locked,
    }),
  };
}

export function parseCooldownDurationMs(raw: string): number {
  const match = DURATION_PATTERN.exec(raw);
  const amountText = match?.[1];
  const unitText = match?.[2];
  const unit = unitText === undefined ? undefined : DURATION_UNITS[unitText];
  if (amountText === undefined || unit === undefined) {
    throw new ForgeFailure({
      code: INPUT_INVALID,
      message:
        "Cooldown duration must be a positive integer with ms, s, m, h, or d.",
      retry: "never",
    });
  }
  const amount = Number(amountText);
  if (!Number.isSafeInteger(amount) || amount > MAX_COOLDOWN_MS / unit) {
    throw new ForgeFailure({
      code: INPUT_INVALID,
      message: "Cooldown duration cannot exceed 24 hours.",
      retry: "never",
    });
  }
  return amount * unit;
}

export function isCooldownActive(
  cooldown: PolicyCooldown,
  now: number,
): boolean {
  if (!isTimestamp(now)) return false;
  if (cooldown.locked) return false;
  if (now < cooldown.startedAt) return false;
  if (now >= cooldown.expiresAt) return false;
  return true;
}

export function evaluatePolicy(
  input: unknown,
  hardDenyRules: readonly string[] = [],
): PolicyEvaluation {
  const hardDeny = parseRuleList(hardDenyRules, "hardDenyRules");
  if (!hardDeny.ok) return denyInvalid(hardDeny.reason);
  if (!isPlainObject(input))
    return denyInvalid("evaluation input must be a plain object");
  if (!hasOnlyKeys(input, EVALUATION_KEY_SET))
    return denyInvalid("evaluation input contains an unknown field");
  if (
    !Object.hasOwn(input, "scope") ||
    !Object.hasOwn(input, "now") ||
    !Object.hasOwn(input, "knownRules")
  )
    return denyInvalid("evaluation input is missing a required field");
  const { scope, now, knownRules, repoConfig, cooldowns, storeReadable } =
    input;
  if (storeReadable !== undefined && typeof storeReadable !== "boolean")
    return denyInvalid("storeReadable must be a boolean");
  if (storeReadable === false) return denyInvalid("policy store is unreadable");
  if (!isTimestamp(now)) return denyInvalid("evaluation now is malformed");
  if (!isRule(scope)) return denyInvalid("evaluation scope is malformed");
  const known = parseRuleList(knownRules, "knownRules");
  if (!known.ok) return denyInvalid(known.reason);
  if (!known.value.has(scope))
    return denyInvalid(`unknown policy rule: ${scope}`);

  const repoRelaxed = new Set<string>();
  if (repoConfig !== undefined) {
    if (!isPlainObject(repoConfig))
      return denyInvalid("repoConfig must be a plain object");
    if (!hasOnlyKeys(repoConfig, REPO_CONFIG_KEY_SET))
      return denyInvalid("repoConfig contains an unknown field");
    if (Object.hasOwn(repoConfig, "relaxedRules")) {
      const relaxed = parseRuleList(repoConfig.relaxedRules, "relaxedRules");
      if (!relaxed.ok) return denyInvalid(relaxed.reason);
      for (const rule of relaxed.value) {
        if (!known.value.has(rule))
          return denyInvalid(`unknown policy rule in repoConfig: ${rule}`);
        repoRelaxed.add(rule);
      }
    }
  }

  let activeCooldown: PolicyCooldown | undefined;
  if (cooldowns !== undefined) {
    if (!Array.isArray(cooldowns))
      return denyInvalid("cooldowns must be an array");
    for (const raw of cooldowns) {
      const parsed = validateCooldown(raw);
      if (!parsed.ok) return denyInvalid(parsed.reason);
      if (!known.value.has(parsed.value.scope))
        return denyInvalid(
          `cooldown references unknown policy rule: ${parsed.value.scope}`,
        );
      if (
        parsed.value.scope === scope &&
        isCooldownActive(parsed.value, now) &&
        (activeCooldown === undefined ||
          parsed.value.expiresAt > activeCooldown.expiresAt ||
          (parsed.value.expiresAt === activeCooldown.expiresAt &&
            parsed.value.id > activeCooldown.id))
      ) {
        activeCooldown = parsed.value;
      }
    }
  }

  const preliminary: PolicyEvaluation =
    activeCooldown !== undefined
      ? { decision: "allow", activeCooldown }
      : repoRelaxed.has(scope)
        ? { decision: "allow" }
        : { decision: "deny" };

  if (hardDeny.value.has(scope)) {
    return {
      decision: "deny",
      matchedHardDeny: scope,
      code: HARD_POLICY_DENY,
      reason: `policy rule ${scope} is hard-denied and cannot be relaxed`,
    };
  }
  return preliminary;
}

export function createPolicyDenial(evaluation: PolicyEvaluation): ForgeFailure {
  return new ForgeFailure({
    code: evaluation.code ?? HARD_POLICY_DENY,
    message: evaluation.reason ?? "policy denied",
    retry: "never",
  });
}
