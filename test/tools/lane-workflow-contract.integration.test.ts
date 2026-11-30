import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localIdentityResolver } from "../../src/assembly/identity.ts";
import { LocalState } from "../../src/assembly/state.ts";
import { consume, inspect } from "../../tools/lane-step.ts";
import {
  cliFixture,
  expectedContext,
  inspectFixture,
} from "./lane-step-fixture.ts";

const { createAssembly, localContext } = await import("#built-assembly");
const { dispatch } = await import("#built-dispatch");
const holder = "lane-step-builder";
const device = "lane-step-fixture";
const namespace = "forge/work";
const runId = "01a2383e-8792-49e9-928c-e5efd693fb8d";
const anotherRun = "123a383e-8792-49e9-928c-e5efd693fb8d";
const sha = (hex: string) => `sha256:${hex.repeat(64)}`;
const route = {
  instanceId: "fixture-codex",
  model: "gpt-6.2-sol",
  reasoningEffort: "high",
};
const proposal = (
  request: ReturnType<typeof inspectFixture>["request"],
  generation: number,
) => ({
  id: request.issue,
  project: request.workspace,
  branch: request.branch,
  head: request.expectedHead,
  brief: request.brief,
  expectedBase: request.expectedHead,
  generation,
  run: { id: runId, version: 1, inputDigest: sha("a") },
  routes: { builder: route, reviewer: { ...route, model: "gpt-6.1-sol" } },
  limits: { calls: 4, reviewRounds: 1, ciFixRounds: 1, activeHours: 1 },
});
type Binding = ReturnType<typeof proposal>;

function withLane(
  run: (fixture: ReturnType<typeof cliFixture>, root: string) => Promise<void>,
) {
  return async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "lane-workflow-"));
    try {
      await run(cliFixture(root), root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

async function stored(repo: string) {
  const state = new LocalState(join(repo, ".forge", "state.sqlite"));
  try {
    const owner = await state.open(false);
    return {
      first: owner?.get(namespace, `lane-workflow:${runId}`),
      second: owner?.get(namespace, `lane-workflow:${anotherRun}`),
    };
  } finally {
    await state.close();
  }
}

const inspected = {
  status: "inspected",
  runId,
  revision: 1,
  bindingDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) as unknown,
};
const refusal = (field: string, code: string) => ({
  status: "refused",
  field,
  code,
});

test(
  "approved run binding inspects through lane-step consume and hands back no launch authority",
  withLane(async (f) => {
    const context = expectedContext(f.request);
    const original = await f.run(f.request);
    expect(original.exitCode, original.stderr).toBe(0);
    expect(JSON.parse(original.stdout)).toEqual({ status: "context", context });

    const before = f.snapshot();
    const binding = proposal(f.request, f.generation);
    const run = (candidate: Binding, current = context) =>
      f.run(
        { context: current, step: { kind: "workflow", binding: candidate } },
        [],
        ["consume"],
      );
    const initial = await run(binding);
    expect(
      JSON.parse(initial.stdout),
      "approved run binding admission",
    ).toEqual(inspected);
    expect(initial.exitCode, initial.stderr).toBe(0);
    expect(f.snapshot()).toEqual(before);

    const second = await run({
      ...binding,
      run: { ...binding.run, id: anotherRun },
    });
    expect(JSON.parse(second.stdout)).toEqual({
      ...inspected,
      runId: anotherRun,
    });
    expect(second.exitCode, second.stderr).toBe(0);
    const accepted = await stored(f.repo);
    expect(accepted.first).toMatchObject({
      revision: 1,
      value: {
        bindingDigest: (
          JSON.parse(initial.stdout) as { bindingDigest: unknown }
        ).bindingDigest,
      },
    });
    expect(accepted.second).toMatchObject({
      revision: 1,
      value: {
        bindingDigest: (JSON.parse(second.stdout) as { bindingDigest: unknown })
          .bindingDigest,
      },
    });
    expect(accepted.first?.value).not.toEqual(accepted.second?.value);

    const changes = [
      [
        { ...binding, brief: { ...binding.brief, digest: sha("b") } },
        { ...context, digest: sha("b") },
        "brief.digest",
        "BRIEF_DIGEST_MISMATCH",
      ],
      [
        { ...binding, branch: "feat/different" },
        { ...context, branch: "feat/different" },
        "branch",
        "CONTEXT_MISMATCH",
      ],
      [
        { ...binding, project: f.repo },
        { ...context, workspace: f.repo },
        "workspace",
        "CONTEXT_MISMATCH",
      ],
    ] as const;
    for (const [candidate, current, field, code] of changes) {
      const result = await run(candidate, current);
      expect(JSON.parse(result.stdout), field).toEqual(refusal(field, code));
      expect(result.exitCode).toBe(2);
      expect(await stored(f.repo)).toEqual(accepted);
    }
    expect(existsSync(join(f.repo, ".git", "forge-lane-runs"))).toBe(false);
    expect(f.snapshot()).toEqual(before);
  }),
);

async function native(
  root: string,
  repo: string,
  generation: number,
  run: (
    call: (op: string, input: unknown) => ReturnType<typeof dispatch>,
  ) => Promise<void>,
) {
  const deviceRoot = join(root, "device");
  const env = {
    ...process.env,
    FORGE_DEVICE_ID: device,
    FORGE_SESSION: holder,
  };
  const assembly = await createAssembly({
    root: repo,
    deviceRoot,
    oneShot: true,
    providers: { env },
  });
  const context = localContext(
    assembly,
    { kind: "human", id: "local-cli" },
    holder,
  );
  try {
    await run((op, input) =>
      dispatch(assembly.catalog, op, input, {
        caller: "human",
        context: { ...context, leaseGeneration: generation },
        resolveContext: localIdentityResolver(deviceRoot, env, false),
      }),
    );
  } finally {
    await assembly.close();
  }
}

test(
  "closed launch contract admits the valid input through native catalog dispatch",
  withLane(async (f, root) => {
    const binding = proposal(f.request, f.generation);
    await native(root, f.repo, f.generation, async (call) => {
      expect(await call("lane.show", { id: binding.id })).toMatchObject({
        ok: true,
      });
      expect(
        await call("lane.workflow", binding),
        "closed launch contract native admission",
      ).toMatchObject({
        ok: true,
        result: inspected,
      });
    });
    const original = await stored(f.repo);
    expect(original.first?.revision).toBe(1);

    await native(root, f.repo, f.generation, async (call) => {
      const otherRoute = {
        ...binding.routes,
        builder: { ...binding.routes.builder, model: "different-model" },
      };
      const changes = [
        { ...binding, brief: { ...binding.brief, digest: sha("b") } },
        { ...binding, branch: "feat/different" },
        { ...binding, project: f.repo },
        { ...binding, routes: otherRoute },
        { ...binding, run: { ...binding.run, inputDigest: sha("b") } },
        { ...binding, run: { ...binding.run, version: 2 } },
        { ...binding, expectedBase: "b".repeat(40) },
        { ...binding, limits: { ...binding.limits, calls: 3 } },
      ];
      for (const candidate of changes) {
        expect(await call("lane.workflow", candidate)).toMatchObject({
          ok: false,
          error: { code: "INPUT_CONFLICT" },
        });
        expect(await stored(f.repo)).toEqual(original);
      }
      for (const candidate of invalidBindings(binding)) {
        expect(await call("lane.workflow", candidate)).toMatchObject({
          ok: false,
          error: { code: "INPUT_INVALID" },
        });
        expect(await stored(f.repo)).toEqual(original);
      }
      const { run, routes, ...rest } = binding;
      const repeat = { routes, run, ...rest };
      expect(await call("lane.workflow", repeat)).toMatchObject({
        ok: true,
        result: inspected,
      });
    });
    expect(await stored(f.repo)).toEqual(original);
  }),
);

const payload = "unexpected-payload";
function invalidBindings(binding: Binding): unknown[] {
  return [
    { ...binding, holder: { actor: payload } },
    { ...binding, session: payload },
    { ...binding, operation: "pr.merge" },
    { ...binding, argv: ["git", "push"] },
    { ...binding, prompt: payload },
    { ...binding, env: { INJECT: payload } },
    { ...binding, result: "PASS" },
    { ...binding, run: { ...binding.run, prompt: payload } },
    { ...binding, brief: { ...binding.brief, text: payload } },
    {
      ...binding,
      routes: { ...binding.routes, builder: { ...route, argv: [payload] } },
    },
    { ...binding, limits: { ...binding.limits, unbounded: true } },
  ];
}

test("malformed workflow payloads refuse before lane-step discovery", async () => {
  const f = inspectFixture();
  const reads = {
    ...f.reads,
    control: () => Promise.resolve("running" as const),
  };
  const approved = proposal(f.request, 1);
  const context = expectedContext(f.request);
  expect(await inspect(f.request, reads)).toEqual({
    status: "context",
    context,
  });
  expect(f.calls).toContain("lane");
  f.calls.length = 0;

  const request = (binding: unknown) => ({
    context,
    step: { kind: "workflow", binding },
  });
  const inputs = [
    ...invalidBindings(approved).map(request),
    {
      ...request(approved),
      step: { ...request(approved).step, argv: [payload] },
    },
    {
      ...request(approved),
      step: { ...request(approved).step, kind: "pr.merge" },
    },
    { context, step: { kind: "verify-brief", prompt: payload } },
    { context, step: { kind: "gate", result: "PASS" } },
  ];
  for (const input of inputs) {
    const result = await consume(input, reads);
    expect(result).toMatchObject({ status: "refused", code: "INPUT_INVALID" });
    expect(JSON.stringify(result)).not.toContain(payload);
    expect(f.calls).toEqual([]);
  }
});
