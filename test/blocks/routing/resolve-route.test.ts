import { expect, setDefaultTimeout, test } from "bun:test";
import { yamlConfigCodec } from "../../../src/adapters/config-yaml/index.ts";
import { compileBundle } from "../../../src/blocks/agent-config/index.ts";
import {
  parseQuotaSnapshot,
  type QuotaSnapshot,
} from "../../../src/blocks/routing/quota-pace.ts";
import {
  resolveRoute,
  resolveRouteChain,
  type VerifiedScope,
} from "../../../src/blocks/routing/resolve-route.ts";
import { validateRoutingPolicy } from "../../../src/blocks/routing/routing-policy.ts";

setDefaultTimeout(5000);

const now = Date.parse("2030-01-01T00:00:00Z");
const base = {
  provider: "claude",
  model: "alpha",
  options: { effort: "high" },
} as const;
const fast = {
  provider: "codex",
  model: "beta",
  options: { reasoningEffort: "medium", serviceTier: "priority" },
} as const;
const spare = {
  provider: "opencode",
  model: "gamma",
  options: { variant: "low" },
} as const;
const scope: VerifiedScope = {
  user: "sam",
  zoneOrOrg: "personal",
  project: "sample",
  placements: {
    base: { ...base, zoneOrOrg: "personal" },
    fast: { ...fast, zoneOrOrg: "personal" },
    spare: { ...spare, zoneOrOrg: "work" },
  },
  restrictions: { user: {}, zoneOrOrg: {}, project: {} },
};
const saved = {
  schemaVersion: "forge.routing-policy/2",
  providers: {},
  targets: { base, fast, spare },
  roles: { build: { target: "base" } },
};
const shift = {
  id: "shift",
  role: "build",
  target: "fast",
  scope: { project: "sample" },
  until: "2030-01-02T00:00:00Z",
};
const denied = { ok: false, code: "NO_ELIGIBLE_TARGET" } as const;

function validated(input: unknown) {
  const policy = validateRoutingPolicy(input, "routing/policy.json");
  if ("code" in policy) throw new Error(policy.message);
  return policy;
}

test("project override wins over matching zone and user regardless of order", () => {
  const zone = { ...shift, id: "org", scope: { zoneOrOrg: "personal" } };
  const user = {
    ...shift,
    id: "person",
    target: "base",
    scope: { user: "sam" },
  };
  const policy = validated({
    ...saved,
    temporary: [shift, { ...zone, target: "base" }, user],
  });
  expect(resolveRoute(policy, scope, "build", now)).toEqual({
    ok: true,
    ...fast,
  });
  expect(
    resolveRoute(
      validated({ ...saved, temporary: [zone, user] }),
      scope,
      "build",
      now,
    ),
  ).toEqual({ ok: true, ...fast });
});

test("expiry restores the baseline at the exact deadline and afterwards", () => {
  const policy = validated({ ...saved, temporary: [shift] });
  for (const offset of [0, 1]) {
    expect(
      resolveRoute(policy, scope, "build", Date.parse(shift.until) + offset),
    ).toEqual({ ok: true, ...base });
  }
});

test("saved bundle resolves the project override with exactly the Codex priority options", () => {
  const encode = (text: string) => new TextEncoder().encode(text);
  const input = { ...saved, temporary: [shift] };
  const result = compileBundle(
    new Map([
      [
        "agent-config.yaml",
        encode(
          "schemaVersion: forge.agent-config/1\nprofile:\n  name: sample\n  dataRule: discount\n  harnesses: [codex]\n  routing: routing/policy.json\n",
        ),
      ],
      ["routing/policy.json", encode(JSON.stringify(input))],
    ]),
    yamlConfigCodec,
  );
  if (!result.ok) throw new Error(JSON.stringify(result.problems));
  const route = resolveRoute(result.bundle.routingPolicy, scope, "build", now);
  expect(route).toEqual({ ok: true, ...fast });
  expect(route).toEqual(resolveRoute(validated(input), scope, "build", now));
});

test("cross-zone primary and override both fail closed", () => {
  const primary = validated({
    ...saved,
    roles: { build: { target: "spare" } },
  });
  const override = validated({
    ...saved,
    temporary: [{ ...shift, target: "spare" }],
  });
  for (const policy of [primary, override])
    expect(resolveRoute(policy, scope, "build", now)).toEqual(denied);
});

test("fallback skips a foreign zone and rebuilds options on provider change", () => {
  const policy = validated({
    ...saved,
    targets: {
      ...saved.targets,
      base: { ...base, fallbacks: ["spare", "fast"] },
    },
  });
  const restrictions = {
    ...scope.restrictions,
    user: { deniedProviders: ["claude"] },
  } as const;
  expect(
    resolveRoute(policy, { ...scope, restrictions }, "build", now),
  ).toEqual({ ok: true, ...fast });
});

test("project placement cannot lift inherited denials even on the last fallback", () => {
  const policy = validated({
    ...saved,
    targets: { ...saved.targets, base: { ...base, fallbacks: ["fast"] } },
  });
  const restrictions = {
    user: { deniedProviders: ["codex"] },
    zoneOrOrg: { deniedTargets: ["base"] },
    project: {},
  } as const;
  expect(
    resolveRoute(policy, { ...scope, restrictions }, "build", now),
  ).toEqual(denied);
});

test("legacy matrix with empty roles resolves only with a verified matching target", () => {
  const policy = validated({
    ...saved,
    roles: {},
    targets: {
      base: { providerInstanceId: "claude", model: "alpha", effort: "high" },
    },
    tiers: { matrix: [{ role: "build", target: "base" }] },
  });
  expect(resolveRoute(policy, scope, "build", now)).toEqual({
    ok: true,
    ...base,
  });
  expect(
    resolveRoute(policy, { ...scope, placements: {} }, "build", now),
  ).toEqual(denied);
  expect(
    resolveRoute(
      policy,
      { ...scope, placements: { base: { ...fast, zoneOrOrg: "personal" } } },
      "build",
      now,
    ),
  ).toEqual(denied);
});

test("every scope field must match and an override cannot widen the role binding", () => {
  const policy = validated({
    ...saved,
    roles: { build: { target: "base", scope: { user: "sam" } } },
    temporary: [{ ...shift, scope: { project: "sample", zoneOrOrg: "work" } }],
  });
  expect(resolveRoute(policy, scope, "build", now)).toEqual({
    ok: true,
    ...base,
  });
  expect(
    resolveRoute(policy, { ...scope, user: "other" }, "build", now),
  ).toEqual({ ok: false, code: "SCOPE_MISMATCH" });
});

test("missing bindings and unavailable policies have distinct denials", () => {
  expect(resolveRoute(validated(saved), scope, "constructor", now)).toEqual({
    ok: false,
    code: "UNKNOWN_ROLE",
  });
  expect(
    resolveRoute(validated({ ...saved, roles: {} }), scope, "build", now),
  ).toEqual({ ok: false, code: "POLICY_UNAVAILABLE" });
});

test("priority without an effort skips to the next eligible nested fallback", () => {
  const policy = validated({
    ...saved,
    roles: { build: { target: "spare" } },
    targets: {
      spare: { ...spare, fallbacks: ["fast"] },
      fast: {
        ...fast,
        options: { serviceTier: "priority" },
        fallbacks: ["base"],
      },
      base,
    },
  });
  expect(resolveRoute(policy, scope, "build", now)).toEqual({
    ok: true,
    ...base,
  });
});

const fable = {
  provider: "claude",
  model: "fable-1",
  explicitOnly: true,
} as const;
const placements = (extra: VerifiedScope["placements"]): VerifiedScope => ({
  ...scope,
  placements: { ...scope.placements, ...extra },
});
const quota = (pools: QuotaSnapshot["pools"]): QuotaSnapshot => ({
  schemaVersion: "forge.quota-snapshot/1",
  observedAt: "2030-01-01T00:00:00Z",
  pools,
});

test("explicitOnly fallbacks are dropped unless the context names the target id", () => {
  const policy = validated({
    ...saved,
    targets: { base: { ...base, fallbacks: ["fable"] }, fable },
  });
  const rich = placements({
    fable: { provider: "claude", model: "fable-1", zoneOrOrg: "personal" },
  });
  const dropped = resolveRouteChain(policy, rich, "build", now, {
    explicit: [],
  });
  expect(dropped).toMatchObject({
    ok: true,
    primary: base,
    fallbacks: [],
    quota: { size: "normal" },
  });
  if (dropped.ok)
    expect(dropped.quota?.candidates.map(({ model }) => model)).toEqual([
      "alpha",
    ]);
  const named = resolveRouteChain(policy, rich, "build", now, {
    explicit: ["fable"],
  });
  expect(named).toMatchObject({
    ok: true,
    primary: base,
    fallbacks: [{ provider: "claude", model: "fable-1" }],
  });
  if (named.ok) expect(named.fallbacks[0]).not.toHaveProperty("pool");
});

test("an explicitOnly primary yields the next fallback or no eligible target", () => {
  const policy = validated({
    ...saved,
    roles: { build: { target: "fable" } },
    targets: { fable, spare },
  });
  const rich = placements({
    fable: { provider: "claude", model: "fable-1", zoneOrOrg: "personal" },
  });
  expect(
    resolveRouteChain(policy, rich, "build", now, { explicit: ["other"] }),
  ).toEqual(denied);
  expect(
    resolveRouteChain(policy, rich, "build", now, { explicit: ["fable"] }),
  ).toMatchObject({
    ok: true,
    primary: { provider: "claude", model: "fable-1" },
  });
  const chained = validated({
    ...saved,
    roles: { build: { target: "fable" } },
    targets: { fable: { ...fable, fallbacks: ["fast"] }, fast },
  });
  expect(resolveRouteChain(chained, rich, "build", now, {})).toMatchObject({
    ok: true,
    primary: fast,
  });
});

test("a denied target stays absent even when its pool is surplus", () => {
  const policy = validated({
    ...saved,
    targets: {
      base: { ...base, fallbacks: ["spare"] },
      spare: { ...spare, pool: "glut" },
    },
  });
  const surplus = quota({ glut: { usedPct: 5, windowElapsedPct: 90 } });
  const rich = placements({
    spare: {
      provider: "opencode",
      model: "gamma",
      zoneOrOrg: "personal",
    },
  });
  const restrictions = {
    ...scope.restrictions,
    zoneOrOrg: { deniedTargets: ["spare"] },
  } as const;
  for (const deniedScope of [{ ...rich, restrictions }, scope]) {
    const result = resolveRouteChain(policy, deniedScope, "build", now, {
      quota: surplus,
    });
    expect(result).toMatchObject({
      ok: true,
      primary: base,
      fallbacks: [],
    });
    if (result.ok)
      expect(result.quota?.candidates.map(({ model }) => model)).toEqual([
        "alpha",
      ]);
  }
});

test("surplus promotes ahead of a normal primary at size normal", () => {
  const policy = validated({
    ...saved,
    targets: {
      base: { ...base, pool: "steady", fallbacks: ["fast"] },
      fast: { ...fast, pool: "glut" },
    },
  });
  const snapshot = quota({
    steady: { usedPct: 50, windowElapsedPct: 60 },
    glut: { usedPct: 10, windowElapsedPct: 90 },
  });
  const result = resolveRouteChain(policy, scope, "build", now, {
    quota: snapshot,
    size: "normal",
  });
  expect(result).toMatchObject({
    ok: true,
    primary: fast,
    fallbacks: [base],
    quota: {
      size: "normal",
      snapshotAt: "2030-01-01T00:00:00Z",
      candidates: [
        { pool: "steady", state: "normal", action: "demoted" },
        { pool: "glut", state: "surplus", action: "promoted" },
      ],
    },
  });
  if (result.ok) expect(result.primary).not.toHaveProperty("pool");
});

test("a hot primary demotes for small but keeps first place for hard", () => {
  const policy = validated({
    ...saved,
    targets: {
      base: { ...base, pool: "sear", fallbacks: ["fast"] },
      fast: { ...fast, pool: "steady" },
    },
  });
  const snapshot = quota({
    sear: { usedPct: 90, windowElapsedPct: 40 },
    steady: { usedPct: 50, windowElapsedPct: 60 },
  });
  for (const [size, firstModel] of [
    ["small", "beta"],
    ["hard", "alpha"],
  ] as const) {
    const result = resolveRouteChain(policy, scope, "build", now, {
      quota: snapshot,
      size,
    });
    expect(result).toMatchObject({
      ok: true,
      primary: { model: firstModel },
      quota: {
        candidates: [
          { pool: "sear", state: "hot" },
          { pool: "steady", state: "normal" },
        ],
      },
    });
  }
});

test("exhausted pools refuse with retryAt and recover once cooldown passes", () => {
  const policy = validated({
    ...saved,
    targets: {
      base: { ...base, pool: "sear", fallbacks: ["fast"] },
      fast: { ...fast, pool: "ember" },
    },
  });
  const reset = "2030-01-01T06:00:00Z";
  const exhausted = quota({
    sear: { usedPct: 99, resetsAt: reset },
    ember: { usedPct: 97, resetsAt: "2030-01-01T08:00:00Z" },
  });
  expect(
    resolveRouteChain(policy, scope, "build", now, { quota: exhausted }),
  ).toEqual({ ok: false, code: "QUOTA_EXHAUSTED", retryAt: reset });
  const cooled = quota({
    sear: { cooldownUntil: "2029-12-31T00:00:00Z" },
    ember: { usedPct: 40, windowElapsedPct: 60 },
  });
  expect(
    resolveRouteChain(policy, scope, "build", now, { quota: cooled }),
  ).toMatchObject({ ok: true, primary: fast });
});

test("resolveRouteChain without context is identical to the existing output", () => {
  const policy = validated({
    ...saved,
    targets: {
      ...saved.targets,
      base: { ...base, fallbacks: ["fast"] },
    },
  });
  expect(resolveRouteChain(policy, scope, "build", now)).toEqual({
    ok: true,
    primary: base,
    fallbacks: [fast],
  });
});

test("an unpaced chain strips the internal pool field from every choice", () => {
  const policy = validated({
    ...saved,
    targets: {
      base: { ...base, pool: "claude/alpha", fallbacks: ["fast"] },
      fast: { ...fast, pool: "codex/beta" },
      spare,
    },
  });
  expect(resolveRouteChain(policy, scope, "build", now)).toEqual({
    ok: true,
    primary: base,
    fallbacks: [fast],
  });
  expect(resolveRoute(policy, scope, "build", now)).toEqual({
    ok: true,
    ...base,
  });
});

for (const usedPct of [93, 100]) {
  test(`Claude at ${usedPct}% yields to free Antigravity usage`, () => {
    const other = {
      model: fast.model,
      provider: "antigravity",
      options: {},
    } as const;
    const policy = validated({
      ...saved,
      targets: {
        base: { ...base, pool: "personal", fallbacks: ["fast"] },
        fast: other,
      },
    });
    const snapshot = quota({
      personal: { usedPct, windowElapsedPct: 50 },
      antigravity: { usedPct: 0, windowElapsedPct: 50 },
    });
    const parsed = parseQuotaSnapshot(snapshot);
    expect(parsed.snapshot).toEqual(snapshot);
    const result = resolveRouteChain(
      policy,
      placements({ fast: { ...other, zoneOrOrg: "personal" } }),
      "build",
      now,
      { quota: parsed.snapshot! },
    );
    expect(result).toMatchObject({
      ok: true,
      primary: other,
      fallbacks: usedPct === 100 ? [] : [base],
      quota: {
        chosenWithoutUsage: false,
        candidates: [
          { state: usedPct === 100 ? "exhausted" : "hot" },
          { state: "surplus" },
        ],
      },
    });
  }, 5000);
}

test("missing and stale usage identify a choice made without data", () => {
  for (const snapshot of [quota({}), quota({ claude: { usedPct: 100 } })]) {
    expect(
      resolveRouteChain(validated(saved), scope, "build", now + 21_600_001, {
        quota: snapshot,
      }),
    ).toMatchObject({
      primary: base,
      quota: {
        chosenWithoutUsage: true,
        candidates: [{ provider: "claude", state: "unknown" }],
      },
    });
  }
}, 5000);

test("explicit IDs cannot inject a banned model even with a matching placement", () => {
  const policy = validated({
    ...saved,
    targets: { base },
    bannedModels: ["beta"],
  });
  expect(
    resolveRoute(policy, scope, "build", now, { explicit: ["fast", "beta"] }),
  ).toEqual({ ok: true, ...base });
});

test("account IDs survive pacing and provider denial covers every account", () => {
  const targets = {
    base: { ...base, account: "One.1", fallbacks: ["fast"] },
    fast: { ...base, account: "two_2" },
  };
  const policy = validated({ ...saved, targets });
  const local = {
    ...scope,
    placements: { ...scope.placements, fast: scope.placements.base! },
  };
  for (const context of [undefined, {}]) {
    expect(
      resolveRouteChain(policy, local, "build", now, context),
    ).toMatchObject({
      primary: { account: "One.1" },
      fallbacks: [{ account: "two_2" }],
    });
    expect(
      resolveRouteChain(
        policy,
        {
          ...local,
          restrictions: {
            ...scope.restrictions,
            user: { deniedProviders: ["claude"] },
          },
        },
        "build",
        now,
        context,
      ),
    ).toEqual(denied);
  }
});
test("account-free answers retain their serialized shape and key order", () => {
  const policy = validated({
    ...saved,
    targets: { base: { ...base, pool: "shared", fallbacks: ["fast"] }, fast },
  });
  expect(JSON.stringify(resolveRouteChain(policy, scope, "build", now))).toBe(
    JSON.stringify({ ok: true, primary: base, fallbacks: [fast] }),
  );
});
