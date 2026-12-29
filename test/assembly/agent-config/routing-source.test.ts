import { expect, test } from "bun:test";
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
