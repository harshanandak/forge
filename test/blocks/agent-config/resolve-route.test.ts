import { expect, setDefaultTimeout, test } from "bun:test";
import { yamlConfigCodec } from "../../../src/adapters/config-yaml/index.ts";
import { compileBundle } from "../../../src/blocks/agent-config/index.ts";
import {
  resolveRoute,
  type VerifiedScope,
} from "../../../src/blocks/agent-config/resolve-route.ts";
import { validateRoutingPolicy } from "../../../src/blocks/agent-config/routing-policy.ts";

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
