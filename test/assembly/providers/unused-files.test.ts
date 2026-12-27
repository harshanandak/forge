import { relay } from "../../fixtures/owner-approval.ts";
import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssembly, localContext } from "../../../src/assembly/index.ts";
import * as providerModule from "../../../src/assembly/providers.ts";
import { createAssemblyProviders } from "../../../src/assembly/providers.ts";
import type { ProcessPort } from "../../../src/ports/process.ts";

import { gitResolutionFixture } from "../../fixtures/git-resolution.ts";

async function assembled(strict: boolean) {
  using git = gitResolutionFixture();
  let available = false;
  const modes: unknown[] = [];
  const root = mkdtempSync(join(tmpdir(), "pure-provider-"));
  const directory = join(root, ".git");
  mkdirSync(directory);
  const providers = createAssemblyProviders(
    root,
    {
      env: git.env,
      supervision: {
        cleanupTimeoutMs: 100,
        pollIntervalMs: 25,
        drainTimeoutMs: 50,
        maxConcurrent: 1,
      },
    },
    {
      capability: "forge.process/v1",
      resolve: git.resolve,
      containment: () =>
        Promise.resolve(
          available
            ? { available: true, backend: "windows-job" }
            : { available: false, reason: "fixture" },
        ),
      run: (_, args, options) => {
        modes.push(options.containment);
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stdout: args.includes("--absolute-git-dir")
            ? `${directory}\n${directory}\n`
            : "a".repeat(40),
          stderr: "",
          timedOut: false,
          truncated: false,
          durationMs: 0,
        });
      },
    },
  );
  const openFiles = spyOn(providers, "openFiles");
  const factory = spyOn(
    providerModule,
    "createAssemblyProviders",
  ).mockReturnValue(providers);
  const stateRoot = spyOn(providerModule, "projectStateRoot").mockResolvedValue(
    root,
  );
  const prefix = spyOn(providerModule, "idPrefixObservation").mockResolvedValue(
    [],
  );
  const block = join(root, "fixture");
  mkdirSync(block);
  const operations = Object.fromEntries(
    (strict ? ["strict"] : ["crypto", "denied"]).map((verb) => [
      `probe.${verb}`,
      {
        input: "value.json",
        output: "value.json",
        context: "project",
        effects: strict ? ["files:read"] : [],
        ...(strict ? { processContainment: "strict" } : {}),
        idempotent: true,
        callers: ["human", "agent"],
        stability: "experimental",
        timeoutMs: 10000,
      },
    ]),
  );
  writeFileSync(
    join(block, "forge.block.json"),
    JSON.stringify({
      schemaVersion: "forge.block/1",
      id: "example.org/pure",
      version: "1.0.0",
      authorAbi: "forge.author/v2",
      profile: "trusted-action/v2",
      entry: "entry.cjs",
      docs: "docs.json",
      requires: [
        ...(strict ? [] : [{ slot: "crypto", interface: "forge.crypto@1" }]),
        { slot: "files", interface: "forge.files@1" },
      ],
      operations,
    }),
  );
  writeFileSync(
    join(block, "docs.json"),
    JSON.stringify({
      operations: Object.fromEntries(
        Object.keys(operations).map((op) => [
          op,
          { title: op, summary: "Probe services." },
        ]),
      ),
    }),
  );
  writeFileSync(join(block, "value.json"), '{"type":"string"}');
  writeFileSync(
    join(block, "entry.cjs"),
    strict
      ? "module.exports={'probe.strict':async ({services})=>(await services.files.snapshot({paths:[],maxBytes:100,timeoutMs:5000,maxOutputBytes:100})).head}"
      : "module.exports={'probe.crypto':({input,services})=>services.crypto.sha256(input),'probe.denied':({services})=>services.files.roots.project}",
  );
  const assembly = await createAssembly({
    root,
    deviceRoot: join(root, "device"),
  });
  let sequence = 0;
  const invoke = (op: string, input: unknown) =>
    assembly.catalog.invoke({
      schemaVersion: "forge.invocation/1",
      requestId: `pure-${++sequence}`,
      op,
      input,
      caller: "human",
      context: localContext(
        assembly,
        { kind: "human", id: "fixture" },
        "fixture",
      ),
    });
  try {
    expect(await invoke("block.add", { path: "./fixture" })).toMatchObject({
      ok: true,
    });
    const checked = await invoke("block.check", { path: "./fixture" });
    expect(checked.ok).toBe(true);
    if (!checked.ok) throw Error(JSON.stringify(checked));
    const digest = (checked.result as { digest: string }).digest;
    expect(await relay(invoke, "block.admit", { digest })).toMatchObject({
      ok: true,
    });
    if (strict) {
      expect(
        await relay(invoke, "config.grant", {
          digest,
          effects: ["files:read"],
        }),
      ).toMatchObject({ ok: true });
      expect(await invoke("probe.strict", "")).toMatchObject({
        ok: false,
        error: { code: "CONTAINMENT_UNAVAILABLE" },
      });
      expect(modes).toEqual([]);
      available = true;
      expect(await invoke("probe.strict", "")).toMatchObject({
        ok: true,
        result: "a".repeat(40),
      });
      expect(modes.length).toBeGreaterThanOrEqual(2);
      expect(new Set(modes)).toEqual(new Set(["strict"]));
      return;
    }
    expect(await invoke("probe.crypto", "fixture")).toMatchObject({
      ok: true,
      result: providers
        .crypto({
          op: "probe.crypto",
          effects: strict ? ["files:read"] : [],
          ...(strict ? { processContainment: "strict" } : {}),
          signal: new AbortController().signal,
          deadline: Date.now() + 10000,
          processContainment: "supervised",
        })
        .sha256("fixture"),
    });
    expect(openFiles).not.toHaveBeenCalled();
    expect(await invoke("probe.denied", "")).toMatchObject({
      ok: false,
      error: {
        code: "EFFECT_UNDECLARED",
        message: "Clone file access requires files:read or files:write",
      },
    });
    expect(openFiles).not.toHaveBeenCalled();
  } finally {
    await assembly.close();
    factory.mockRestore();
    stateRoot.mockRestore();
    prefix.mockRestore();
    openFiles.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
}
test(
  "assembled pure crypto never opens the block's unused file service",
  () => assembled(false),
  30000,
);
test(
  "a strict files-only operation requires containment for Git discovery and snapshots",
  () => assembled(true),
  30000,
);

test("an operation without file effects starts no Git discovery and cannot use the slot", async () => {
  let starts = 0;
  const process: ProcessPort = {
    capability: "forge.process/v1",
    resolve: () => ({ kind: "resolved", path: "git" }),
    run: () => {
      starts++;
      throw new Error("Unexpected Git discovery");
    },
  };
  const lease = await createAssemblyProviders(
    "/project",
    { env: {} },
    process,
  ).openFiles({
    op: "sample.list",
    effects: [],
    signal: new AbortController().signal,
    deadline: Date.now() + 30000,
    processContainment: "supervised",
  });
  expect(starts).toBe(0);
  expect(() => lease.value.read("file", 100)).toThrow(
    "files:read or files:write",
  );
  expect(() => lease.value.roots).toThrow("files:read or files:write");
  await lease.close();
}, 5000);
