import { expect, setDefaultTimeout, test } from "bun:test";
import { yamlConfigCodec } from "../../../src/adapters/config-yaml/index.ts";
import { compileBundle } from "../../../src/blocks/agent-config/index.ts";

import { activeTemporary } from "../../../src/blocks/routing/routing-policy.ts";

setDefaultTimeout(5000);

const primary = {
  provider: "codex",
  model: "alpha",
  options: { reasoningEffort: "medium", serviceTier: "priority" },
  fallbacks: ["B", "C"],
};
const backup = {
  provider: "claude",
  model: "beta",
  options: { effort: "high" },
};
const targets = {
  A: primary,
  B: backup,
  C: { provider: "opencode", model: "gamma" },
};
const override = {
  id: "shift",
  role: "build",
  target: "B",
  scope: { project: "sample" },
  until: "2030-01-01T00:00:00Z",
};
const policy = {
  schemaVersion: "forge.routing-policy/2",
  providers: {},
  targets,
  roles: { build: { target: "A" }, edit: { target: "B" } },
  temporary: [override],
};
const manifest = `schemaVersion: forge.agent-config/1
profile:
  name: sample
  dataRule: discount
  harnesses: [codex]
  routing: routing/policy.json
`;
function compile(input: unknown) {
  const encode = (text: string) => new TextEncoder().encode(text);
  return compileBundle(
    new Map([
      ["agent-config.yaml", encode(manifest)],
      ["routing/policy.json", encode(JSON.stringify(input))],
    ]),
    yamlConfigCodec,
  );
}
function bundle(input: unknown) {
  const result = compile(input);
  if (!result.ok) throw new Error(JSON.stringify(result.problems));
  return result.bundle;
}
function reject(input: unknown) {
  const result = compile(input);
  if (result.ok) throw new Error("Accepted invalid routing");
  expect(result.problems[0]?.path).toBe("routing/policy.json");
  return result.problems.map((p) => p.at);
}
test("every role names an executable target with ordered fallbacks", () => {
  const routing = bundle(policy).routingPolicy;
  expect(routing).toMatchObject({
    available: true,
    targets,
    roles: policy.roles,
    temporary: [override],
  });
});
test("missing target identifies the role reference", () => {
  expect(
    reject({ ...policy, roles: { build: { target: "missing" } } }),
  ).toContain("/roles/build/target");
});
test("fallback cycles are refused", () => {
  expect(
    reject({
      ...policy,
      targets: { ...targets, B: { ...backup, fallbacks: ["A"] } },
    }),
  ).toContain("/targets/B/fallbacks/0");
});
test("override until must be a real ISO instant", () => {
  for (const until of ["tomorrow", "2030-02-30T00:00:00Z", "2030-01-01"])
    reject({ ...policy, temporary: [{ ...override, until }] });
});
test("provider options cannot cross providers", () => {
  for (const target of [
    { ...primary, options: { effort: "high" } },
    { ...backup, options: { serviceTier: "priority" } },
  ])
    reject({ ...policy, targets: { ...targets, A: target } });
});
test("Codex service tiers are closed", () => {
  reject({
    ...policy,
    targets: {
      ...targets,
      A: { ...primary, options: { serviceTier: "turbo" } },
    },
  });
});
test("legacy tiers migrate explicit bindings deterministically without a resolver", () => {
  const legacy = {
    ...policy,
    roles: {},
    tiers: {
      matrix: [
        { role: "build", target: "A" },
        { role: "edit", provider: "claude", model: "beta", effort: "high" },
      ],
    },
  };
  const first = bundle(legacy).routingPolicy;
  expect(first).toEqual(bundle(legacy).routingPolicy);
  expect(first).toMatchObject({
    available: true,
    roles: { build: { target: "A" }, edit: { target: "matrix.edit" } },
    targets: { "matrix.edit": backup },
  });
});
test("minimal bundles preserve routing bytes and report routing unavailable", () => {
  for (const roles of [
    {},
    { build: { provider: "opencode", model: "opencode/fast" } },
    { edit: { provider: "opencode" } },
  ]) {
    const input = {
      schemaVersion: policy.schemaVersion,
      roles,
      providers: { default: "claude", disabled: ["pi"] },
    };
    const result = bundle(input);
    expect(result.routingPolicy).toEqual({ available: false });
    expect(new TextDecoder().decode(result.routing[0]?.content)).toBe(
      JSON.stringify(input),
    );
  }
});
test("scope restrictions and references are closed across all paths", () => {
  for (const scope of [
    { user: "a" },
    { zoneOrOrg: "team" },
    { project: "test" },
  ])
    bundle({ ...policy, roles: { build: { target: "A", scope } } });
  reject({ ...policy, unknown: true });
  reject({ ...policy, temporary: [{ ...override, scope: { system: "all" } }] });
  reject({ ...policy, temporary: [{ ...override, target: "missing" }] });
  reject({ ...policy, temporary: [{ ...override, role: "missing" }] });
  reject({
    ...policy,
    targets: { ...targets, B: { ...backup, fallbacks: ["missing"] } },
  });
});

test("temporary overrides expire at the exact instant and IDs are unique", () => {
  const routing = bundle(policy).routingPolicy;
  if (!routing.available) throw new Error("Routing unavailable");
  const until = Date.parse(override.until);
  expect(activeTemporary(routing, until - 1)).toEqual([override]);
  expect(activeTemporary(routing, until)).toEqual([]);
  reject({ ...policy, temporary: [override, { ...override, target: "C" }] });
});
test("Fable models must be explicitOnly and pool fields carry through", () => {
  const fable = {
    provider: "claude",
    model: "Fable-3",
    explicitOnly: true,
    pool: "canary-quota",
  };
  expect(
    bundle({ ...policy, targets: { ...targets, D: fable } }).routingPolicy,
  ).toMatchObject({ targets: { D: fable } });
  for (const entry of [
    { provider: "claude", model: "fable-1" },
    { provider: "opencode", model: "my-FABLE", explicitOnly: false },
  ]) {
    const result = compile({ ...policy, targets: { ...targets, D: entry } });
    if (result.ok) throw new Error("Accepted a Fable target");
    expect(result.problems[0]).toMatchObject({
      at: "/targets/D/explicitOnly",
      message: "Fable targets must be explicitOnly.",
    });
  }
});

test("pool accepts any snapshot pool key up to the shared length cap", () => {
  for (const pool of ["codex/alpha", "claude beta@fast", "x".repeat(256)])
    expect(
      bundle({
        ...policy,
        targets: { ...targets, C: { ...targets.C, pool } },
      }).routingPolicy,
    ).toMatchObject({ targets: { C: { pool } } });
  for (const pool of ["", "x".repeat(257)])
    expect(
      reject({
        ...policy,
        targets: { ...targets, C: { ...targets.C, pool } },
      }),
    ).toContain("/targets");
});

test("legacy provider instance targets retain explicit options", () => {
  const legacy = {
    ...policy,
    temporary: [],
    roles: {},
    targets: {
      worker: {
        providerInstanceId: "opencode",
        model: "gamma",
        variant: "high",
      },
    },
    tiers: { matrix: [{ role: "edit", target: "worker" }] },
  };
  expect(bundle(legacy).routingPolicy).toMatchObject({
    available: true,
    targets: {
      worker: {
        provider: "opencode",
        model: "gamma",
        options: { variant: "high" },
      },
    },
  });
  reject({ ...legacy, providers: { disabled: ["opencode"] } });
});

test("model bans identify the source model and ban across policy forms", () => {
  const minimal = {
    schemaVersion: policy.schemaVersion,
    providers: {},
    roles: { build: { provider: "claude", model: "beta" } },
  };
  expect(
    bundle({ ...minimal, bannedModels: ["claude/beta"] }).routingPolicy,
  ).toEqual({ available: false });
  for (const [at, input] of [
    ["/roles/build/model", minimal],
    ["/targets/B/model", policy],
    [
      "/tiers/matrix/0/model",
      {
        ...policy,
        roles: {},
        targets: {},
        tiers: { matrix: [{ role: "build", ...backup }] },
      },
    ],
    [
      "/targets/B/model",
      {
        ...policy,
        roles: {},
        tiers: { matrix: [] },
        targets: { B: { providerInstanceId: "claude", model: " beta " } },
      },
    ],
  ] as const) {
    const result = compile({ ...input, bannedModels: ["other", " BETA "] });
    if (result.ok) throw new Error("Accepted banned model");
    expect(result.problems[0]).toMatchObject({
      code: "FILE_INVALID",
      at,
      message: "Model banned by /bannedModels/1.",
    });
  }
});
test("model bans are bounded and unique after normalization", () => {
  const names = Array.from({ length: 512 }, (_, i) => String(i));
  bundle({ ...policy, bannedModels: names });
  for (const bannedModels of [["a", " A "], [" "], [...names, "extra"]])
    reject({ ...policy, bannedModels });
});

test("accounts require IDs and providers and cannot override disabled providers", () => {
  for (const entry of [
    { account: "one", model: "beta" },
    { ...backup, account: "bad id" },
  ])
    reject({ ...policy, targets: { ...targets, B: entry } });
  for (const account of ["One.1", "two_2"]) {
    const input = {
      ...policy,
      roles: {},
      tiers: { matrix: [{ role: "build", ...backup, account }] },
    };
    expect(bundle(input).routingPolicy).toMatchObject({
      targets: { "matrix.build": { account } },
    });
    reject({
      ...input,
      targets: { A: { ...targets.C } },
      temporary: [],
      providers: { disabled: ["claude"] },
    });
  }
});
