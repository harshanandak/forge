import { expect, spyOn, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { directApproval } from "../../../src/assembly/approval.ts";
import { foreground } from "../../../src/assembly/policy/commands.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { INPUT_INVALID } from "../../../src/blocks/policy/cooldown.ts";
import manifest from "../../../src/blocks/policy/forge.block.json" with { type: "json" };
import coolInputSchema from "../../../src/blocks/policy/schemas/cool-input.json" with { type: "json" };
import emptyInputSchema from "../../../src/blocks/policy/schemas/empty-input.json" with { type: "json" };
import type { McpCandidate } from "../../../src/contract/mcp.ts";
import type {
  InvocationRequest,
  OperationDeclaration,
  StateRecord,
} from "../../../src/generated/types.ts";
import type { DeletableStateClient } from "../../../src/ports/state.ts";

setDefaultTimeout(30_000);

function withTempProject(
  run: (paths: {
    root: string;
    stateRoot: string;
    manifestRoot: string;
    deviceRoot: string;
    projectId: string;
  }) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "forge-policy-cmd-"));
  const deviceRoot = join(root, "device");
  const forgeDir = join(root, ".forge");
  const projectId = randomUUID();
  mkdirSync(forgeDir, { recursive: true });
  writeFileSync(
    join(forgeDir, "project.json"),
    JSON.stringify({ schema: 1, id: projectId }),
  );
  return run({
    root,
    stateRoot: root,
    manifestRoot: root,
    deviceRoot,
    projectId,
  }).finally(() => {
    rmSync(root, { recursive: true, force: true });
  });
}

function makeTarget(
  op: "policy.cool" | "policy.lock" | "policy.show",
): McpCandidate {
  return {
    op,
    blockId: manifest.id,
    declaredOp: op,
    declaration: manifest.operations[op] as unknown as OperationDeclaration,
    inputSchema: op === "policy.cool" ? coolInputSchema : emptyInputSchema,
    outputSchema: {},
    docs: { title: op, summary: op },
    admitted: true,
    builtin: true,
  };
}

function makeRequest(
  op: "policy.cool" | "policy.lock" | "policy.show",
  root: string,
  input: Record<string, unknown>,
  dryRun?: boolean,
): InvocationRequest {
  return {
    schemaVersion: "forge.invocation/1",
    requestId: randomUUID(),
    op,
    input,
    caller: "human",
    context: {
      actor: { kind: "human", id: "owner" },
      project: { id: root },
    },
    ...(dryRun === undefined ? {} : { dryRun }),
  };
}

function memoryApprovalState(): Pick<DeletableStateClient, "put"> {
  return {
    put(key, value, options): StateRecord {
      return {
        namespace: "forge/core-approvals",
        key,
        value,
        revision: options.expectRevision + 1,
        updatedAt: new Date(1_700_000_000_000).toISOString(),
        updatedBy: { kind: "human", id: "owner" },
      };
    },
  };
}

test("policy.cool names the project, rule, and duration in the approval prompt and refuses when absent", async () => {
  await withTempProject(async (paths) => {
    const cool = foreground.get("policy.cool")!;
    let seenAsk: string | undefined;
    let seenDisplayAsk: string | undefined;
    let caught: unknown;
    try {
      await cool(
        makeRequest("policy.cool", paths.root, {
          scope: "rule.alpha",
          for: "30m",
        }),
        makeTarget("policy.cool"),
        {
          ...paths,
          attendedApproval: (ask, displayAsk) => {
            seenAsk = ask;
            seenDisplayAsk = displayAsk;
            return Promise.resolve(undefined);
          },
        },
      );
    } catch (error) {
      caught = error;
    }
    expect(seenAsk).toStartWith("Record a cooldown for policy rule rule.alpha");
    expect(seenAsk).toContain("no Forge rule reads");
    expect(seenDisplayAsk).toContain("no Forge rule reads");
    expect(seenAsk).toContain("30m");
    expect(seenAsk).toContain(paths.projectId);
    expect(seenDisplayAsk).toContain("rule.alpha");
    expect(seenDisplayAsk).toContain("30m");
    expect(seenDisplayAsk).toContain(paths.projectId);
    expect(caught).toMatchObject({
      error: { code: "APPROVAL_REQUIRED", retry: "never" },
    });
    expect(existsSync(join(paths.deviceRoot, "records.sqlite"))).toBe(false);
  });
});

test("policy.cool rejects caller-supplied diffDigest before asking for approval", async () => {
  await withTempProject(async (paths) => {
    const cool = foreground.get("policy.cool")!;
    let asked = false;
    let caught: unknown;
    try {
      await cool(
        makeRequest("policy.cool", paths.root, {
          scope: "rule.alpha",
          for: "30m",
          diffDigest: `sha256:${"a".repeat(64)}`,
        }),
        makeTarget("policy.cool"),
        {
          ...paths,
          attendedApproval: () => {
            asked = true;
            return Promise.resolve(undefined);
          },
        },
      );
    } catch (error) {
      caught = error;
    }
    expect(asked).toBe(false);
    expect(caught).toMatchObject({
      error: { code: INPUT_INVALID, retry: "never" },
    });
  });
});

test("policy.cool refuses with APPROVAL_REQUIRED when approval proof is bound to different input", async () => {
  await withTempProject(async (paths) => {
    const cool = foreground.get("policy.cool")!;
    const wrongProof = directApproval({
      state: memoryApprovalState(),
      op: "policy.cool",
      input: { scope: "rule.other", for: "30m" },
      deviceRoot: paths.deviceRoot,
      projectRoot: paths.root,
      method: "attended",
      ask: "Relax rule.other for 30m.",
      relay: { harness: "test", id: "session-1", pid: 1 },
    });
    let caught: unknown;
    try {
      await cool(
        makeRequest("policy.cool", paths.root, {
          scope: "rule.alpha",
          for: "30m",
        }),
        makeTarget("policy.cool"),
        { ...paths, attendedApproval: () => Promise.resolve(wrongProof) },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      error: { code: "APPROVAL_REQUIRED", retry: "never" },
    });
    expect(existsSync(join(paths.deviceRoot, "records.sqlite"))).toBe(false);
  });
});

test("policy.cool rejects durations over 24 hours before asking for approval", async () => {
  await withTempProject(async (paths) => {
    const cool = foreground.get("policy.cool")!;
    let asked = false;
    let caught: unknown;
    try {
      await cool(
        makeRequest("policy.cool", paths.root, {
          scope: "rule.alpha",
          for: "25h",
        }),
        makeTarget("policy.cool"),
        {
          ...paths,
          attendedApproval: () => {
            asked = true;
            return Promise.resolve(undefined);
          },
        },
      );
    } catch (error) {
      caught = error;
    }
    expect(asked).toBe(false);
    expect(caught).toMatchObject({
      error: { code: INPUT_INVALID, retry: "never" },
    });
  });
});

test("policy.lock and policy.show require no approval and do not create a missing device store", async () => {
  await withTempProject(async (paths) => {
    let asked = false;
    const attendedApproval = () => {
      asked = true;
      return Promise.resolve(undefined);
    };
    const show = foreground.get("policy.show")!;
    const shown = await show(
      makeRequest("policy.show", paths.root, {}),
      makeTarget("policy.show"),
      { ...paths, attendedApproval },
    );
    expect(shown.ok).toBe(true);
    expect(shown).toMatchObject({ result: { active: [], cooldowns: [] } });

    const lock = foreground.get("policy.lock")!;
    const locked = await lock(
      makeRequest("policy.lock", paths.root, {}),
      makeTarget("policy.lock"),
      { ...paths, attendedApproval },
    );
    expect(locked.ok).toBe(true);
    expect(locked).toMatchObject({
      result: { action: "lock", count: 0, changed: [] },
    });
    expect(asked).toBe(false);
    expect(existsSync(join(paths.deviceRoot, "records.sqlite"))).toBe(false);
  });
});

test("policy.cool refuses mismatched project context and dry-run writes", async () => {
  await withTempProject(async (paths) => {
    const cool = foreground.get("policy.cool")!;
    let wrongProject: unknown;
    try {
      await cool(
        makeRequest("policy.cool", join(paths.root, "other"), {
          scope: "rule.alpha",
          for: "30m",
        }),
        makeTarget("policy.cool"),
        paths,
      );
    } catch (error) {
      wrongProject = error;
    }
    expect(wrongProject).toMatchObject({
      error: { code: "INPUT_CONFLICT", retry: "never" },
    });

    let dryRunError: unknown;
    try {
      await cool(
        makeRequest(
          "policy.cool",
          paths.root,
          { scope: "rule.alpha", for: "30m" },
          true,
        ),
        makeTarget("policy.cool"),
        paths,
      );
    } catch (error) {
      dryRunError = error;
    }
    expect(dryRunError).toMatchObject({
      error: { code: "UNAVAILABLE", retry: "never" },
    });
  });
});

test("policy.show refuses cloud-bound projects", async () => {
  await withTempProject(async (paths) => {
    writeFileSync(
      join(paths.root, ".forge/cloud.json"),
      JSON.stringify({
        schema: 1,
        identity: paths.projectId,
        origin: "https://example.com",
        project: "alpha",
      }),
    );
    await expect(
      foreground.get("policy.show")!(
        makeRequest("policy.show", paths.root, {}),
        makeTarget("policy.show"),
        paths,
      ),
    ).rejects.toThrow("Policy requires a local Forge project");
  });
});

test("policy.show requires both project context and a manifest", async () => {
  await withTempProject(async (paths) => {
    const show = foreground.get("policy.show")!;
    const req = makeRequest("policy.show", paths.root, {});
    await expect(
      show({ ...req, context: {} }, makeTarget("policy.show"), paths),
    ).rejects.toMatchObject({ error: { code: "CONTEXT_MISSING" } });
    rmSync(join(paths.root, ".forge/project.json"));
    await expect(show(req, makeTarget("policy.show"), paths)).rejects.toThrow(
      "Initialize the Forge project",
    );
  });
});

for (const replaceProject of [true, false]) {
  test(
    replaceProject
      ? "policy.cool rechecks project identity after opening state"
      : "approved cooldowns carry a recording notice through show and lock",
    async () => {
      await withTempProject(async (paths) => {
        const input = { scope: "rule.alpha", for: "30m" };
        const result = foreground.get("policy.cool")!(
          makeRequest("policy.cool", paths.root, input),
          makeTarget("policy.cool"),
          {
            ...paths,
            attendedApproval: (ask) => {
              if (replaceProject)
                writeFileSync(
                  join(paths.root, ".forge/project.json"),
                  JSON.stringify({ schema: 1, id: randomUUID() }),
                );
              return Promise.resolve(
                directApproval({
                  state: memoryApprovalState(),
                  op: "policy.cool",
                  input,
                  deviceRoot: paths.deviceRoot,
                  projectRoot: paths.root,
                  method: "attended",
                  ask,
                  relay: { harness: "test", id: "session-1", pid: 1 },
                }),
              );
            },
          },
        );
        if (replaceProject) {
          await expect(result).rejects.toThrow(
            "project changed during state open",
          );
          return;
        }
        const notice: unknown = expect.stringContaining("no Forge rule reads");
        expect(await result).toMatchObject({
          result: { notice, action: "cool" },
        });
        for (const op of ["policy.show", "policy.lock"] as const) {
          const reply = await foreground.get(op)!(
            makeRequest(op, paths.root, {}),
            makeTarget(op),
            paths,
          );
          expect(reply).toMatchObject({
            result: {
              notice,
              ...(op === "policy.lock"
                ? { count: 1 }
                : { active: [{ scope: input.scope }] }),
            },
          });
        }
      });
    },
  );
}

test("policy.show honors cancellation after state acquisition", async () => {
  await withTempProject(async (paths) => {
    const controller = new AbortController();
    const device = LocalState.deviceRecords(paths.deviceRoot, true);
    const spy = spyOn(LocalState, "deviceRecords").mockReturnValueOnce(device);
    const acquire = device.acquire.bind(device);
    device.acquire = async (...args) => {
      const handle = await acquire(...args);
      controller.abort(new Error("cancelled after open"));
      return handle;
    };
    try {
      await expect(
        foreground.get("policy.show")!(
          makeRequest("policy.show", paths.root, {}),
          makeTarget("policy.show"),
          paths,
          controller.signal,
        ),
      ).rejects.toThrow("cancelled after open");
    } finally {
      spy.mockRestore();
    }
  });
});
