import { createHash, randomUUID } from "node:crypto";
import { ForgeFailure } from "../../contract/failure.ts";
import type { StateOwner } from "../../core/state/index.ts";
import { refuse } from "../../core/trust/index.ts";
import type { Actor } from "../../generated/types.ts";
import {
  INPUT_INVALID,
  isCooldownActive,
  parseCooldownDurationMs,
  validateCooldown,
  type PolicyCooldown,
} from "./cooldown.ts";

export const POLICY_NAMESPACE = "~builtin/policy";

type PolicyState = Pick<StateOwner, "get" | "put" | "list">;

export interface CoolReceipt {
  readonly action: "cool";
  readonly changed: PolicyCooldown;
  readonly returnsAt: string;
}

export interface LockReceipt {
  readonly action: "lock";
  readonly lockedAt: string;
  readonly changed: readonly PolicyCooldown[];
  readonly count: number;
  readonly returnsAt: string;
}

export interface PolicyShowResult {
  readonly now: number;
  readonly active: readonly PolicyCooldown[];
  readonly cooldowns: readonly PolicyCooldown[];
}

function invalid(message: string): never {
  throw new ForgeFailure({ code: INPUT_INVALID, message, retry: "never" });
}

function digestFor(
  project: string,
  scope: string,
  durationMs: number,
  actor: string,
): string {
  return `sha256:${createHash("sha256")
    .update(JSON.stringify({ project, scope, durationMs, actor }))
    .digest("hex")}`;
}

export function policyCooldowns(
  owner: PolicyState | undefined,
  project: string,
  now: () => number = Date.now,
): {
  cool(
    scope: string,
    duration: string,
    actor: Actor,
    diffDigest?: string,
  ): CoolReceipt;
  lock(actor: Actor): LockReceipt;
  show(): PolicyShowResult;
} {
  const prefix = `cooldown/${project}/`;
  const readAll = () =>
    (owner?.list(POLICY_NAMESPACE, prefix) ?? []).map((row) => {
      const parsed = validateCooldown(row.value);
      if (!parsed.ok) invalid(parsed.reason);
      return { row, cooldown: parsed.value };
    });

  return {
    cool(scope, duration, actor, diffDigest) {
      if (!owner) refuse("PROVIDER_MISSING", "Policy state is unavailable.");
      const durationMs = parseCooldownDurationMs(duration);
      const startedAt = now();
      const expiresAt = startedAt + durationMs;
      const id = randomUUID();
      const candidate = {
        id,
        scope,
        startedAt,
        expiresAt,
        actor: actor.id,
        diffDigest:
          diffDigest ?? digestFor(project, scope, durationMs, actor.id),
        locked: false,
      };
      const parsed = validateCooldown(candidate);
      if (!parsed.ok) invalid(parsed.reason);
      owner.put(POLICY_NAMESPACE, prefix + id, parsed.value, actor, {
        expectRevision: 0,
      });
      return {
        action: "cool",
        changed: parsed.value,
        returnsAt: new Date(expiresAt).toISOString(),
      };
    },
    lock(actor) {
      const at = now();
      const lockedAt = new Date(at).toISOString();
      const entries = readAll();
      const changed: PolicyCooldown[] = [];
      if (owner) {
        for (const { row, cooldown } of entries) {
          if (cooldown.locked) continue;
          const next: PolicyCooldown = { ...cooldown, locked: true };
          owner.put(POLICY_NAMESPACE, row.key, next, actor, {
            expectRevision: row.revision,
          });
          changed.push(next);
        }
      }
      return {
        action: "lock",
        lockedAt,
        changed,
        count: changed.length,
        returnsAt: lockedAt,
      };
    },
    show() {
      const at = now();
      const cooldowns = readAll().map(({ cooldown }) => cooldown);
      return {
        now: at,
        active: cooldowns.filter((cooldown) => isCooldownActive(cooldown, at)),
        cooldowns,
      };
    },
  };
}
