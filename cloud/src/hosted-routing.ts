import { canonicalJson } from "../../src/core/config/pointer.ts";
import {
  parseQuotaSnapshot,
  type PaceSize,
  type QuotaSnapshot,
} from "../../src/blocks/agent-config/quota-pace.ts";
import {
  resolveRouteChain,
  type QuotaDiagnostics,
  type RouteResult,
  type VerifiedScope,
} from "../../src/blocks/agent-config/resolve-route.ts";
import {
  validateRoutingPolicy,
  type RoutingPolicy,
} from "../../src/blocks/agent-config/routing-policy.ts";

export const HOSTED_ROUTING_INPUT_VERSION =
  "forge.hosted-routing-input/1" as const;
export const HOSTED_ROUTING_BODY_BYTES = 64 * 1024;

export type HostedRoutingInput = {
  readonly schemaVersion: typeof HOSTED_ROUTING_INPUT_VERSION;
  readonly revision: number;
  readonly tenant: string;
  readonly project: string;
  readonly scope: VerifiedScope;
  readonly policy: unknown;
  readonly quota?: QuotaSnapshot;
  readonly expiresAt: string;
  readonly updatedAt: string;
};

export type HostedRoutingProjectScope = {
  readonly tenant: string;
  readonly project: string;
};

export type HostedRoutingIdentity = HostedRoutingProjectScope & {
  readonly user: string;
};

export type HostedRoutingRefusalCode =
  | "UNKNOWN_VERSION"
  | "INVALID_INPUT"
  | "MISSING_POLICY"
  | "INVALID_POLICY"
  | "INVALID_QUOTA"
  | "SCOPE_MISMATCH"
  | "EXPIRED_INPUT"
  | "ADMIN_REQUIRED"
  | "UNKNOWN_ROLE"
  | "NO_ELIGIBLE_TARGET"
  | "QUOTA_EXHAUSTED";

export type HostedRoutingRefusal = {
  readonly ok: false;
  readonly code: HostedRoutingRefusalCode;
  readonly message: string;
  readonly retryAt?: string;
};

export type HostedRoutingStore = {
  get(key: string): HostedRoutingInput | undefined;
  set(key: string, value: HostedRoutingInput): void;
  revisionOf?(key: string): number | undefined;
  transaction?<T>(run: () => T): T;
};

export type ValidatedHostedRouting =
  | HostedRoutingRefusal
  | {
      readonly ok: true;
      readonly input: HostedRoutingInput;
      readonly policy: Extract<RoutingPolicy, { available: true }>;
      readonly quota?: QuotaSnapshot;
    };

export type HostedRouteResolution =
  | HostedRoutingRefusal
  | {
      readonly ok: true;
      readonly revision: number;
      readonly primary: Omit<Extract<RouteResult, { ok: true }>, "ok">;
      readonly fallbacks: Omit<Extract<RouteResult, { ok: true }>, "ok">[];
      readonly quota: QuotaDiagnostics;
    };

const INPUT_KEYS = [
  "schemaVersion",
  "revision",
  "tenant",
  "project",
  "scope",
  "policy",
  "quota",
  "expiresAt",
  "updatedAt",
];
const SCOPE_KEYS = [
  "user",
  "zoneOrOrg",
  "project",
  "placements",
  "restrictions",
];
const PLACEMENT_KEYS = ["provider", "model", "zoneOrOrg"];
const RULE_KEYS = ["deniedProviders", "deniedTargets"];
const IDENTITY_KEYS = ["user", "zoneOrOrg", "project"] as const;
const RFC3339 =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && !v.includes("\0");
const isTime = (v: unknown): v is string =>
  typeof v === "string" && RFC3339.test(v) && Number.isFinite(Date.parse(v));
const only = (v: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(v).every((k) => keys.includes(k));
const isStrList = (v: unknown) =>
  v === undefined ||
  (Array.isArray(v) && v.every((s) => typeof s === "string"));
const fail = (
  code: HostedRoutingRefusalCode,
  message: string,
  retryAt?: string,
): HostedRoutingRefusal => ({
  ok: false,
  code,
  message,
  ...(retryAt === undefined ? {} : { retryAt }),
});

function stripUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripUndefined);
  if (isRec(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value))
      if (v !== undefined) out[k] = stripUndefined(v);
    return out;
  }
  return value;
}

export function canonicalHostedRoutingJson(value: HostedRoutingInput): string {
  return canonicalJson(stripUndefined(value));
}

function isValidScope(value: unknown): value is VerifiedScope {
  if (!isRec(value) || !only(value, SCOPE_KEYS)) return false;
  if (!IDENTITY_KEYS.every((k) => isText(value[k]))) return false;
  if (!isRec(value.placements) || !isRec(value.restrictions)) return false;
  const restrictions = value.restrictions;
  if (
    Object.values(value.placements).some(
      (p) =>
        !isRec(p) ||
        !only(p, PLACEMENT_KEYS) ||
        !PLACEMENT_KEYS.every((k) => isText(p[k])),
    )
  )
    return false;
  if (!only(restrictions, IDENTITY_KEYS)) return false;
  return IDENTITY_KEYS.every((k) => {
    const rule = restrictions[k];
    return (
      isRec(rule) &&
      only(rule, RULE_KEYS) &&
      RULE_KEYS.every((f) => isStrList(rule[f]))
    );
  });
}

export function routingInputKey(
  tenant: string,
  project: string,
  user: string,
): string {
  if (!isText(tenant) || !isText(project) || !isText(user))
    throw new Error("Invalid tenant, project or user identifier");
  return `${tenant}\0${project}\0${user}`;
}

export function createHostedRoutingStore(): HostedRoutingStore {
  const entries = new Map<string, HostedRoutingInput>();
  return {
    get: (key) => entries.get(key),
    set: (key, value) => void entries.set(key, value),
    revisionOf: (key) => entries.get(key)?.revision,
  };
}

function validateInput(
  value: unknown,
  expected: HostedRoutingProjectScope,
  requiredUser: string | undefined,
  now: number,
): ValidatedHostedRouting {
  if (!isRec(value) || !only(value, INPUT_KEYS))
    return fail("INVALID_INPUT", "Invalid hosted routing input shape.");
  if (value.schemaVersion !== HOSTED_ROUTING_INPUT_VERSION)
    return fail("UNKNOWN_VERSION", "Unsupported hosted routing input version.");
  if (
    typeof value.revision !== "number" ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1
  )
    return fail("INVALID_INPUT", "Revision must be a positive integer.");
  if (!isText(value.tenant) || !isText(value.project))
    return fail("INVALID_INPUT", "Tenant and project must be non-empty.");
  if (value.tenant !== expected.tenant || value.project !== expected.project)
    return fail("SCOPE_MISMATCH", "Input belongs to another tenant/project.");
  if (!isTime(value.expiresAt) || !isTime(value.updatedAt))
    return fail("INVALID_INPUT", "Timestamps must be RFC 3339 date-times.");
  if (Date.parse(value.expiresAt) <= now)
    return fail("EXPIRED_INPUT", "Hosted routing input has expired.");
  if (!isValidScope(value.scope))
    return fail("INVALID_INPUT", "Hosted routing scope is invalid.");
  if (
    value.scope.project !== expected.project ||
    (requiredUser !== undefined && value.scope.user !== requiredUser)
  )
    return fail("SCOPE_MISMATCH", "Scope does not match authorized identity.");
  if (value.policy === undefined || value.policy === null)
    return fail("MISSING_POLICY", "Hosted routing policy is missing.");
  const policy = validateRoutingPolicy(
    value.policy,
    "hosted/routing-policy.json",
  );
  if ("code" in policy) return fail("INVALID_POLICY", policy.message);
  if (!policy.available)
    return fail("MISSING_POLICY", "Hosted routing policy is unavailable.");
  let quota: QuotaSnapshot | undefined;
  if ("quota" in value && value.quota !== undefined) {
    const parsed = parseQuotaSnapshot(value.quota);
    if (parsed.snapshot === undefined)
      return fail("INVALID_QUOTA", parsed.warning ?? "Invalid quota snapshot.");
    quota = parsed.snapshot;
  }
  return {
    ok: true,
    input: value as unknown as HostedRoutingInput,
    policy,
    ...(quota === undefined ? {} : { quota }),
  };
}

export function validateHostedRoutingInput(
  value: unknown,
  expected: HostedRoutingIdentity,
  now: number,
): ValidatedHostedRouting {
  if (!isText(expected.user))
    return fail("SCOPE_MISMATCH", "Authorized user must be non-empty.");
  return validateInput(value, expected, expected.user, now);
}

export function loadHostedRoutingInput(
  store: HostedRoutingStore,
  expected: HostedRoutingIdentity,
  now: number,
): ValidatedHostedRouting {
  if (
    !isText(expected.tenant) ||
    !isText(expected.project) ||
    !isText(expected.user)
  )
    return fail(
      "SCOPE_MISMATCH",
      "Tenant, project and user must be non-empty.",
    );
  const stored = store.get(
    routingInputKey(expected.tenant, expected.project, expected.user),
  );
  if (stored === undefined)
    return fail("MISSING_POLICY", "No hosted routing input is stored.");
  return validateHostedRoutingInput(stored, expected, now);
}

export function resolveHostedRoute(
  store: HostedRoutingStore,
  expected: HostedRoutingIdentity,
  role: string,
  now: number,
  request: {
    readonly size?: PaceSize;
    readonly explicit?: readonly string[];
  } = {},
): HostedRouteResolution {
  const loaded = loadHostedRoutingInput(store, expected, now);
  if (!loaded.ok) return loaded;
  const result = resolveRouteChain(
    loaded.policy,
    loaded.input.scope,
    role,
    now,
    {
      ...(loaded.quota === undefined ? {} : { quota: loaded.quota }),
      ...(request.size === undefined ? {} : { size: request.size }),
      ...(request.explicit === undefined ? {} : { explicit: request.explicit }),
    },
  );
  if (!result.ok) {
    const code: HostedRoutingRefusalCode =
      result.code === "POLICY_UNAVAILABLE" ? "MISSING_POLICY" : result.code;
    return fail(code, `Hosted routing refused with ${code}.`, result.retryAt);
  }
  return {
    ok: true,
    revision: loaded.input.revision,
    primary: result.primary,
    fallbacks: result.fallbacks,
    quota: result.quota ?? { size: request.size ?? "normal", candidates: [] },
  };
}

export function refreshHostedRoutingInput(
  store: HostedRoutingStore,
  caller: HostedRoutingProjectScope & {
    readonly isAdmin: boolean;
    readonly user?: string;
  },
  raw: unknown,
  now: number,
):
  | HostedRoutingRefusal
  | {
      readonly ok: true;
      readonly revision: number;
      readonly expiresAt: string;
    } {
  if (!caller.isAdmin)
    return fail("ADMIN_REQUIRED", "Trusted admin authority is required.");
  if (caller.user !== undefined && !isText(caller.user))
    return fail("SCOPE_MISMATCH", "Authorized user must be non-empty.");
  const validated = validateInput(
    raw,
    { tenant: caller.tenant, project: caller.project },
    caller.user,
    now,
  );
  if (!validated.ok) return validated;
  if (
    Buffer.byteLength(canonicalHostedRoutingJson(validated.input)) >
    HOSTED_ROUTING_BODY_BYTES
  )
    return fail(
      "INVALID_INPUT",
      "Hosted routing input exceeds the 64 KiB limit.",
    );
  const key = routingInputKey(
    caller.tenant,
    caller.project,
    validated.input.scope.user,
  );
  const run = () => {
    const existingRevision =
      store.revisionOf !== undefined
        ? store.revisionOf(key)
        : store.get(key)?.revision;
    if (
      existingRevision !== undefined &&
      validated.input.revision <= existingRevision
    )
      return fail("INVALID_INPUT", "Revision must exceed the stored revision.");
    store.set(key, validated.input);
    return {
      ok: true as const,
      revision: validated.input.revision,
      expiresAt: validated.input.expiresAt,
    };
  };
  return store.transaction !== undefined ? store.transaction(run) : run();
}
