import { expect, setDefaultTimeout, test } from "bun:test";
import {
  createHostedRoutingStore,
  HOSTED_ROUTING_INPUT_VERSION,
  loadHostedRoutingInput,
  refreshHostedRoutingInput,
  resolveHostedRoute,
  routingInputKey,
  type HostedRoutingInput,
} from "../../cloud/src/hosted-routing.ts";
import {
  QUOTA_SNAPSHOT_SCHEMA_VERSION,
  type QuotaSnapshot,
} from "../../src/blocks/agent-config/quota-pace.ts";
import {
  resolveRouteChain,
  type VerifiedScope,
} from "../../src/blocks/agent-config/resolve-route.ts";
import { validateRoutingPolicy } from "../../src/blocks/agent-config/routing-policy.ts";

setDefaultTimeout(5000);

const NOW = Date.parse("2030-01-01T00:00:00Z");
const UPDATED_AT = "2030-01-01T00:00:00Z";
const EXPIRES_AT = "2030-01-01T06:00:00Z";

const BASE = {
  provider: "claude",
  model: "alpha",
  options: { effort: "high" },
  pool: "steady",
} as const;
const FAST = {
  provider: "codex",
  model: "beta",
  options: { reasoningEffort: "medium", serviceTier: "priority" },
  pool: "glut",
} as const;
const FABLE = {
  provider: "claude",
  model: "fable-1",
  explicitOnly: true,
} as const;

const SCOPE: VerifiedScope = {
  user: "sam",
  zoneOrOrg: "personal",
  project: "sample",
  placements: {
    base: { provider: "claude", model: "alpha", zoneOrOrg: "personal" },
    fast: { provider: "codex", model: "beta", zoneOrOrg: "personal" },
    fable: { provider: "claude", model: "fable-1", zoneOrOrg: "personal" },
  },
  restrictions: { user: {}, zoneOrOrg: {}, project: {} },
};

const POLICY = {
  schemaVersion: "forge.routing-policy/2",
  providers: {},
  targets: {
    base: { ...BASE, fallbacks: ["fast", "fable"] },
    fast: FAST,
    fable: FABLE,
  },
  roles: { build: { target: "base" } },
};

const QUOTA: QuotaSnapshot = {
  schemaVersion: QUOTA_SNAPSHOT_SCHEMA_VERSION,
  observedAt: UPDATED_AT,
  pools: {
    steady: { usedPct: 50, windowElapsedPct: 60 },
    glut: { usedPct: 10, windowElapsedPct: 90 },
  },
};

function makeInput(
  overrides: Partial<Omit<HostedRoutingInput, "quota">> & {
    readonly quota?: QuotaSnapshot | undefined;
  } = {},
): HostedRoutingInput {
  const { quota, ...rest } = overrides;
  const resolvedQuota = "quota" in overrides ? quota : QUOTA;
  return {
    schemaVersion: HOSTED_ROUTING_INPUT_VERSION,
    revision: 1,
    tenant: "acme",
    project: "sample",
    scope: SCOPE,
    policy: POLICY,
    expiresAt: EXPIRES_AT,
    updatedAt: UPDATED_AT,
    ...rest,
    ...(resolvedQuota === undefined ? {} : { quota: resolvedQuota }),
  };
}

function validatedPolicy(raw: unknown) {
  const result = validateRoutingPolicy(raw, "routing/policy.json");
  if ("code" in result) throw new Error(result.message);
  return result;
}

test("hosted routing matches local resolveRouteChain parity including quota pacing", () => {
  const store = createHostedRoutingStore();
  const input = makeInput();
  const refreshed = refreshHostedRoutingInput(
    store,
    { tenant: "acme", project: "sample", isAdmin: true },
    input,
    NOW,
  );
  expect(refreshed).toEqual({
    ok: true,
    revision: 1,
    expiresAt: EXPIRES_AT,
  });

  const hosted = resolveHostedRoute(
    store,
    { tenant: "acme", project: "sample", user: "sam" },
    "build",
    NOW,
    { size: "normal" },
  );
  const local = resolveRouteChain(
    validatedPolicy(POLICY),
    SCOPE,
    "build",
    NOW,
    {
      quota: QUOTA,
      size: "normal",
    },
  );

  expect(local.ok).toBe(true);
  expect(hosted.ok).toBe(true);
  if (local.ok && hosted.ok) {
    expect(hosted.primary).toEqual(local.primary);
    expect(hosted.fallbacks).toEqual(local.fallbacks);
    expect(hosted.quota).toEqual(
      local.quota ?? { size: "normal", candidates: [] },
    );
  }
});

test("explicitOnly models such as Fable are excluded by default and included only when named", () => {
  const store = createHostedRoutingStore();
  refreshHostedRoutingInput(
    store,
    { tenant: "acme", project: "sample", isAdmin: true },
    makeInput({
      policy: {
        schemaVersion: "forge.routing-policy/2",
        providers: {},
        targets: {
          base: { ...BASE, fallbacks: ["fable"] },
          fable: FABLE,
        },
        roles: { build: { target: "base" } },
      },
      quota: undefined,
    }),
    NOW,
  );

  const defaultResult = resolveHostedRoute(
    store,
    { tenant: "acme", project: "sample", user: "sam" },
    "build",
    NOW,
  );
  expect(defaultResult.ok).toBe(true);
  if (defaultResult.ok) {
    expect(defaultResult.fallbacks).toEqual([]);
    expect(defaultResult.quota.candidates.map((c) => c.model)).toEqual([
      "alpha",
    ]);
  }

  const explicitResult = resolveHostedRoute(
    store,
    { tenant: "acme", project: "sample", user: "sam" },
    "build",
    NOW,
    { explicit: ["fable"] },
  );
  expect(explicitResult.ok).toBe(true);
  if (explicitResult.ok) {
    expect(explicitResult.fallbacks).toEqual([
      { provider: "claude", model: "fable-1", options: {} },
    ]);
  }
});

test("typed refusals fire with no fallback for missing policy, scope mismatch, expiry, unknown version and exhausted quota", () => {
  const store = createHostedRoutingStore();
  const id = { tenant: "acme", project: "sample", user: "sam" };

  expect(resolveHostedRoute(store, id, "build", NOW)).toMatchObject({
    ok: false,
    code: "MISSING_POLICY",
  });

  store.set(
    routingInputKey("acme", "sample", "sam"),
    makeInput({
      schemaVersion:
        "forge.hosted-routing-input/99" as typeof HOSTED_ROUTING_INPUT_VERSION,
    }),
  );
  expect(resolveHostedRoute(store, id, "build", NOW)).toMatchObject({
    ok: false,
    code: "UNKNOWN_VERSION",
  });

  store.set(
    routingInputKey("acme", "sample", "sam"),
    makeInput({ tenant: "other" }),
  );
  expect(resolveHostedRoute(store, id, "build", NOW)).toMatchObject({
    ok: false,
    code: "SCOPE_MISMATCH",
  });

  store.set(
    routingInputKey("acme", "sample", "sam"),
    makeInput({ project: "other" }),
  );
  expect(resolveHostedRoute(store, id, "build", NOW)).toMatchObject({
    ok: false,
    code: "SCOPE_MISMATCH",
  });

  store.set(routingInputKey("acme", "sample", "sam"), makeInput());
  expect(
    resolveHostedRoute(store, id, "build", Date.parse(EXPIRES_AT)),
  ).toMatchObject({
    ok: false,
    code: "EXPIRED_INPUT",
  });

  store.set(
    routingInputKey("acme", "sample", "sam"),
    makeInput({
      quota: {
        schemaVersion: QUOTA_SNAPSHOT_SCHEMA_VERSION,
        observedAt: UPDATED_AT,
        pools: {
          steady: { usedPct: 99, resetsAt: "2030-01-01T04:00:00Z" },
          glut: { usedPct: 98, resetsAt: "2030-01-01T05:00:00Z" },
        },
      },
    }),
  );
  expect(resolveHostedRoute(store, id, "build", NOW)).toEqual({
    ok: false,
    code: "QUOTA_EXHAUSTED",
    message: "Hosted routing refused with QUOTA_EXHAUSTED.",
    retryAt: "2030-01-01T04:00:00Z",
  });

  store.set(
    routingInputKey("acme", "sample", "sam"),
    makeInput({ policy: undefined }),
  );
  expect(resolveHostedRoute(store, id, "build", NOW)).toMatchObject({
    ok: false,
    code: "MISSING_POLICY",
  });
});

test("quota from another project is never consulted", () => {
  const store = createHostedRoutingStore();
  refreshHostedRoutingInput(
    store,
    { tenant: "acme", project: "sample", isAdmin: true },
    makeInput({ quota: undefined }),
    NOW,
  );
  refreshHostedRoutingInput(
    store,
    { tenant: "acme", project: "other-project", isAdmin: true },
    makeInput({
      project: "other-project",
      scope: { ...SCOPE, project: "other-project" },
      quota: {
        schemaVersion: QUOTA_SNAPSHOT_SCHEMA_VERSION,
        observedAt: UPDATED_AT,
        pools: {
          steady: { usedPct: 99, resetsAt: "2030-01-01T04:00:00Z" },
          glut: { usedPct: 99, resetsAt: "2030-01-01T04:00:00Z" },
        },
      },
    }),
    NOW,
  );

  const result = resolveHostedRoute(
    store,
    { tenant: "acme", project: "sample", user: "sam" },
    "build",
    NOW,
  );
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.primary.model).toBe("alpha");
    expect(result.quota.snapshotAt).toBeUndefined();
    expect(result.quota.candidates.every((c) => c.state === "unknown")).toBe(
      true,
    );
  }
});

test("non-admin refresh is refused and leaves the stored input unchanged", () => {
  const store = createHostedRoutingStore();
  const initial = makeInput({ revision: 2 });
  expect(
    refreshHostedRoutingInput(
      store,
      { tenant: "acme", project: "sample", isAdmin: true },
      initial,
      NOW,
    ).ok,
  ).toBe(true);

  const denied = refreshHostedRoutingInput(
    store,
    { tenant: "acme", project: "sample", isAdmin: false },
    makeInput({ revision: 3, expiresAt: "2030-01-02T00:00:00Z" }),
    NOW,
  );
  expect(denied).toMatchObject({ ok: false, code: "ADMIN_REQUIRED" });

  const loaded = loadHostedRoutingInput(
    store,
    { tenant: "acme", project: "sample", user: "sam" },
    NOW,
  );
  expect(loaded.ok).toBe(true);
  if (loaded.ok) {
    expect(loaded.input.revision).toBe(2);
    expect(loaded.input.expiresAt).toBe(EXPIRES_AT);
  }
});

test("admin refresh rejects stale or equal revision and leaves the stored input unchanged", () => {
  const store = createHostedRoutingStore();
  refreshHostedRoutingInput(
    store,
    { tenant: "acme", project: "sample", isAdmin: true },
    makeInput({ revision: 2 }),
    NOW,
  );

  expect(
    refreshHostedRoutingInput(
      store,
      { tenant: "acme", project: "sample", isAdmin: true },
      makeInput({ revision: 2 }),
      NOW,
    ),
  ).toMatchObject({ ok: false, code: "INVALID_INPUT" });

  const loaded = loadHostedRoutingInput(
    store,
    { tenant: "acme", project: "sample", user: "sam" },
    NOW,
  );
  expect(loaded.ok).toBe(true);
  if (loaded.ok) expect(loaded.input.revision).toBe(2);
});

test("missing or empty user refuses with SCOPE_MISMATCH, absent member gets MISSING_POLICY, and mismatched stored user or scope.project refuses with SCOPE_MISMATCH", () => {
  const store = createHostedRoutingStore();
  refreshHostedRoutingInput(
    store,
    { tenant: "acme", project: "sample", isAdmin: true },
    makeInput(),
    NOW,
  );

  const missingUser = {
    tenant: "acme",
    project: "sample",
  } as unknown as Parameters<typeof resolveHostedRoute>[1];
  expect(resolveHostedRoute(store, missingUser, "build", NOW)).toMatchObject({
    ok: false,
    code: "SCOPE_MISMATCH",
  });
  expect(loadHostedRoutingInput(store, missingUser, NOW)).toMatchObject({
    ok: false,
    code: "SCOPE_MISMATCH",
  });

  expect(
    resolveHostedRoute(
      store,
      { tenant: "acme", project: "sample", user: "" },
      "build",
      NOW,
    ),
  ).toMatchObject({ ok: false, code: "SCOPE_MISMATCH" });
  expect(
    resolveHostedRoute(
      store,
      { tenant: "acme", project: "sample", user: "other" },
      "build",
      NOW,
    ),
  ).toMatchObject({ ok: false, code: "MISSING_POLICY" });

  store.set(routingInputKey("acme", "sample", "other"), makeInput());
  expect(
    resolveHostedRoute(
      store,
      { tenant: "acme", project: "sample", user: "other" },
      "build",
      NOW,
    ),
  ).toMatchObject({ ok: false, code: "SCOPE_MISMATCH" });

  store.set(
    routingInputKey("acme", "sample", "sam"),
    makeInput({ scope: { ...SCOPE, project: "other-project" } }),
  );
  expect(
    resolveHostedRoute(
      store,
      { tenant: "acme", project: "sample", user: "sam" },
      "build",
      NOW,
    ),
  ).toMatchObject({ ok: false, code: "SCOPE_MISMATCH" });
});

test("refused admin refresh with mismatched scope leaves the stored input unchanged", () => {
  const store = createHostedRoutingStore();
  refreshHostedRoutingInput(
    store,
    { tenant: "acme", project: "sample", isAdmin: true },
    makeInput({ revision: 2 }),
    NOW,
  );

  expect(
    refreshHostedRoutingInput(
      store,
      { tenant: "acme", project: "sample", isAdmin: true },
      makeInput({ revision: 3, scope: { ...SCOPE, project: "other-project" } }),
      NOW,
    ),
  ).toMatchObject({ ok: false, code: "SCOPE_MISMATCH" });

  const loaded = loadHostedRoutingInput(
    store,
    { tenant: "acme", project: "sample", user: "sam" },
    NOW,
  );
  expect(loaded.ok).toBe(true);
  if (loaded.ok) {
    expect(loaded.input.revision).toBe(2);
    expect(loaded.input.scope.project).toBe("sample");
  }
});
