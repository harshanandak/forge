import { expect, test } from "bun:test";
import { resolveRouteChain } from "../../../src/blocks/routing/resolve-route.ts";
import { restrictRouting } from "../../../src/assembly/agent-config/commands.ts";
import { createAssemblyProviders } from "../../../src/assembly/providers.ts";

const target = { provider: "codex", model: "alpha" } as const;
const selected = {
  user: "owner",
  zoneOrOrg: "personal",
  project: "demo",
  placements: {
    first: { ...target, zoneOrOrg: "personal" },
    denied: { ...target, provider: "pi", zoneOrOrg: "personal" },
    foreign: { ...target, zoneOrOrg: "work" },
  },
} as const;
const policy = {
  available: true,
  targets: { first: target },
  roles: { build: { target: "first" } },
  temporary: ["demo", "other"].map((project) => ({
    id: project,
    role: "build",
    target: "first",
    scope: { project },
    until: "2099-01-01T00:00:00Z",
  })),
} as const;

test("a denied target rejects the entire source", () => {
  expect(restrictRouting(policy, selected, new Set(["codex"]))).toBeUndefined();
}, 5000);

test("only permitted placements and matching overrides survive", () => {
  expect(restrictRouting(policy, selected, new Set(["pi"]))).toEqual({
    policy: { ...policy, temporary: [policy.temporary[0]!] },
    scope: {
      ...selected,
      placements: { first: selected.placements.first },
      restrictions: { user: {}, zoneOrOrg: {}, project: {} },
    },
  });
}, 5000);

test("a recording block cannot read without the effect or after cancellation", async () => {
  const controller = new AbortController();
  const service = createAssemblyProviders(".").routingSource!({
    op: "stub.record",
    effects: [],
    deadline: Date.now() + 5000,
    signal: controller.signal,
    processContainment: "strict",
  });
  const recorded: unknown[] = [];
  const record = async () => recorded.push(await service.read());
  await expect(record()).rejects.toThrow("EFFECT_UNDECLARED");
  controller.abort();
  await expect(record()).rejects.toThrow("SERVICE_EXPIRED");
  expect(recorded).toEqual([]);
}, 5000);

test("an absent device root is unavailable", async () => {
  const service = createAssemblyProviders(".").routingSource!({
    op: "routing.record",
    effects: ["files:read"],
    deadline: Date.now() + 5000,
    signal: new AbortController().signal,
    processContainment: "strict",
  });
  await expect(service.read()).rejects.toThrow("UNAVAILABLE");
}, 5000);

test("project projection retains main's fallback order through a foreign target", () => {
  const next = { provider: "claude", model: "beta" } as const;
  const shared = {
    ...policy,
    roles: {
      build: { target: "first" },
      privateRole: { target: "foreign", scope: { project: "other" } },
    },
    targets: {
      first: { ...target, fallbacks: ["foreign"] },
      foreign: { ...target, model: "hidden", fallbacks: ["second"] },
      second: next,
    },
  };
  const projected = restrictRouting(
    shared,
    {
      ...selected,
      placements: {
        ...selected.placements,
        second: { ...next, zoneOrOrg: "personal" },
      },
    },
    new Set(["pi"]),
  )!;
  expect(JSON.stringify(projected)).not.toMatch(
    /privateRole|foreign|hidden|other/,
  );
  const expected = resolveRouteChain(shared, projected.scope, "build", 0);
  expect(expected).toEqual({
    ok: true,
    primary: { ...target, options: {} },
    fallbacks: [{ ...next, options: {} }],
  });
  expect(
    resolveRouteChain(projected.policy, projected.scope, "build", 0),
  ).toEqual(expected);
}, 5000);
