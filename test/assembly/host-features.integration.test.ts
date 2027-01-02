import { expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createAssembly, localContext } from "#built-assembly";
import type { HostFeature, ResultEnvelope } from "../../src/generated/types.ts";
import { validateBlockManifest } from "../../src/generated/validators.ts";
import { relay } from "../fixtures/owner-approval.ts";

const { blockCapture, captureShippedBlock } = (await import(
  new URL("../../dist/src/assembly/capture.js", import.meta.url).href
)) as typeof import("../../src/assembly/capture.ts");
const { firstPartyBlocks } = (await import(
  new URL("../../dist/src/assembly/first-party.js", import.meta.url).href
)) as typeof import("../../src/assembly/first-party.ts");
const { agentAdapterObservation } = (await import(
  new URL("../../dist/src/assembly/providers.js", import.meta.url).href
)) as typeof import("../../src/assembly/providers.ts");
const { ForgeFailure } = (await import(
  new URL("../../dist/src/contract/failure.js", import.meta.url).href
)) as typeof import("../../src/contract/failure.ts");

setDefaultTimeout(30_000);

const AGENT_DIR = fileURLToPath(firstPartyBlocks["forge/agent"]!);
const ADAPTER_SCHEMA = readFileSync(
  join(AGENT_DIR, "schemas/adapter.json"),
  "utf8",
);
const CONFIG_SCHEMA = readFileSync(
  join(AGENT_DIR, "schemas/config.json"),
  "utf8",
);
const PLAIN_CONFIG_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["adapters"],
  properties: {
    adapters: {
      type: "array",
      default: [],
      items: { type: "object" },
    },
  },
});

function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "forge-host-features-"));
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function writeFeatureBlock(
  dir: string,
  options: {
    id: string;
    noun: string;
    hostFeatures?: readonly HostFeature[];
    includeAdapterSchema?: boolean;
  },
): void {
  const op = `${options.noun}.rules`;
  mkdirSync(join(dir, "schemas"), { recursive: true });
  const files = options.includeAdapterSchema ? ["schemas/adapter.json"] : [];
  writeFileSync(
    join(dir, "forge.block.json"),
    JSON.stringify({
      schemaVersion: "forge.block/1",
      id: options.id,
      version: "1.0.0",
      authorAbi: "forge.author/v2",
      profile: "trusted-action/v2",
      entry: "entry.cjs",
      docs: "docs.json",
      configSchema: "schemas/config.json",
      files,
      ...(options.hostFeatures === undefined
        ? {}
        : { hostFeatures: options.hostFeatures }),
      operations: {
        [op]: {
          input: "schemas/input.json",
          output: "schemas/output.json",
          context: "stateless",
          timeoutMs: 1000,
          effects: [],
          idempotent: true,
          callers: ["human", "agent"],
          stability: "experimental",
        },
      },
    }),
  );
  writeFileSync(
    join(dir, "schemas/config.json"),
    options.includeAdapterSchema ? CONFIG_SCHEMA : PLAIN_CONFIG_SCHEMA,
  );
  if (options.includeAdapterSchema)
    writeFileSync(join(dir, "schemas/adapter.json"), ADAPTER_SCHEMA);
  writeFileSync(
    join(dir, "schemas/input.json"),
    JSON.stringify({ type: "object", additionalProperties: false }),
  );
  writeFileSync(
    join(dir, "schemas/output.json"),
    JSON.stringify({
      type: "object",
      additionalProperties: false,
      required: ["commands"],
      properties: {
        commands: {
          anyOf: [
            { type: "array", items: { type: "string" } },
            { type: "null" },
          ],
        },
      },
    }),
  );
  writeFileSync(
    join(dir, "docs.json"),
    JSON.stringify({
      operations: {
        [op]: {
          title: "Rules",
          summary: "Return rules commands.",
          description: "Returns commandsFor results for memory.rules.",
          examples: [
            { input: {}, output: { commands: ["forge memory rules"] } },
          ],
        },
      },
    }),
  );
  writeFileSync(
    join(dir, "entry.cjs"),
    `module.exports = { ${JSON.stringify(op)}: ({ services }) => ({ commands: services.commandsFor ? services.commandsFor("memory.rules") : null }) };\n`,
  );
}

function writeConfig(root: string, blocks: Record<string, unknown>): void {
  mkdirSync(join(root, ".forge"), { recursive: true });
  writeFileSync(
    join(root, ".forge/config.yaml"),
    JSON.stringify({ schemaVersion: "forge.config/1", blocks }),
  );
}

function makeCaller(assembly: Awaited<ReturnType<typeof createAssembly>>) {
  return (
    op: string,
    input: Record<string, unknown> = {},
  ): Promise<ResultEnvelope> =>
    assembly.catalog.invoke({
      schemaVersion: "forge.invocation/1",
      requestId: op,
      op,
      input,
      caller: "human",
      context: localContext(assembly, { kind: "human", id: "test" }),
    });
}

function manifestWith(hostFeatures?: unknown) {
  return {
    schemaVersion: "forge.block/1",
    id: "example/check",
    version: "1.0.0",
    authorAbi: "forge.author/v2",
    profile: "trusted-action/v2",
    entry: "entry.cjs",
    docs: "docs.json",
    ...(hostFeatures === undefined ? {} : { hostFeatures }),
    operations: {
      "sample.read": {
        input: "input.json",
        output: "output.json",
        context: "stateless",
        timeoutMs: 1000,
        effects: [],
        idempotent: true,
        callers: ["human"],
        stability: "experimental",
      },
    },
  };
}

test("manifest schema checks hostFeatures against the fixed list", () => {
  expect(validateBlockManifest(manifestWith()).ok).toBe(true);
  expect(
    validateBlockManifest(
      manifestWith([
        "adapter-defaults",
        "skills-targets",
        "memory-rules-command",
      ]),
    ).ok,
  ).toBe(true);
  expect(validateBlockManifest(manifestWith(["unknown-feature"])).ok).toBe(
    false,
  );
  expect(
    validateBlockManifest(manifestWith(["skills-targets", "skills-targets"]))
      .ok,
  ).toBe(false);
}, 5000);

test("a shipped block with another id gets declared host features", async () => {
  await withTempDir(async (root) => {
    const customDir = join(root, "shipped-custom");
    const plainDir = join(root, "shipped-plain");
    const missingSchemaDir = join(root, "shipped-missing-schema");
    writeFeatureBlock(customDir, {
      id: "example/custom-host",
      noun: "custom",
      hostFeatures: [
        "adapter-defaults",
        "skills-targets",
        "memory-rules-command",
      ],
      includeAdapterSchema: true,
    });
    writeFeatureBlock(plainDir, {
      id: "example/plain-host",
      noun: "plain",
      includeAdapterSchema: false,
    });
    writeFeatureBlock(missingSchemaDir, {
      id: "example/missing-schema",
      noun: "missing",
      hostFeatures: ["adapter-defaults"],
      includeAdapterSchema: false,
    });
    const mutable = firstPartyBlocks as Record<string, URL>;
    mutable["example/custom-host"] = pathToFileURL(customDir + "/");
    mutable["example/plain-host"] = pathToFileURL(plainDir + "/");
    mutable["example/missing-schema"] = pathToFileURL(missingSchemaDir + "/");
    try {
      const missingBlock = captureShippedBlock(missingSchemaDir, blockCapture);
      let caught: unknown;
      try {
        agentAdapterObservation("missing", missingBlock);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ForgeFailure);
      expect((caught as InstanceType<typeof ForgeFailure>).error).toMatchObject(
        {
          code: "UNAVAILABLE",
          message: "The example/missing-schema block is unavailable.",
        },
      );

      writeConfig(root, {
        memory: {
          source: { builtin: "forge/memory" },
          rename: { memory: "notes" },
        },
        custom: { source: { builtin: "example/custom-host" } },
        plain: { source: { builtin: "example/plain-host" } },
      });
      const assembly = await createAssembly({
        root,
        deviceRoot: join(root, "device"),
        providers: { env: {} },
      });
      try {
        const call = makeCaller(assembly);
        const shown = await call("config.show");
        expect(shown.ok, JSON.stringify(shown)).toBe(true);
        const blocks = (
          shown.result as {
            effective: {
              blocks: Record<
                string,
                { config?: { adapters?: { id: string }[] } }
              >;
            };
          }
        ).effective.blocks;
        expect(blocks.custom?.config?.adapters?.map((a) => a.id)).toEqual([
          "claude",
          "codex",
          "t3",
        ]);
        expect(blocks.plain?.config?.adapters).toEqual([]);

        const customRules = await call("custom.rules");
        expect(customRules.ok, JSON.stringify(customRules)).toBe(true);
        expect(customRules.result).toEqual({ commands: ["forge notes rules"] });

        const plainRules = await call("plain.rules");
        expect(plainRules.ok, JSON.stringify(plainRules)).toBe(true);
        expect(plainRules.result).toEqual({ commands: [] });
      } finally {
        await assembly.close();
      }

      writeConfig(root, {
        custom: {
          source: { builtin: "example/custom-host" },
          config: {
            adapters: [
              { id: "demo", detect: ["DEMO_ENV"], skills: ".custom-skills" },
            ],
          },
        },
      });
      const syncAssembly = await createAssembly({
        root,
        deviceRoot: join(root, "device-sync"),
        providers: { env: {} },
      });
      try {
        const call = makeCaller(syncAssembly);
        const synced = await call("skills.sync");
        expect(synced.ok, JSON.stringify(synced)).toBe(true);
        expect(existsSync(join(root, ".custom-skills"))).toBe(true);
        expect(
          readdirSync(join(root, ".custom-skills")).length,
        ).toBeGreaterThan(0);
      } finally {
        await syncAssembly.close();
      }

      writeConfig(root, {
        custom: {
          source: { builtin: "example/custom-host" },
          config: { adapters: "invalid" },
        },
      });
      const badAssembly = await createAssembly({
        root,
        deviceRoot: join(root, "device-bad"),
        providers: { env: {} },
      });
      try {
        const call = makeCaller(badAssembly);
        const refused = await call("skills.sync");
        expect(refused.ok).toBe(false);
        expect(!refused.ok && refused.error.code).toBe("INPUT_INVALID");
      } finally {
        await badAssembly.close();
      }
    } finally {
      delete mutable["example/custom-host"];
      delete mutable["example/plain-host"];
      delete mutable["example/missing-schema"];
    }
  });
});

test("an outside block declaring hostFeatures receives no extra access", async () => {
  await withTempDir(async (root) => {
    const outsideDir = join(root, "outside-host");
    writeFeatureBlock(outsideDir, {
      id: "example/outside",
      noun: "outside",
      hostFeatures: [
        "adapter-defaults",
        "skills-targets",
        "memory-rules-command",
      ],
      includeAdapterSchema: true,
    });
    writeConfig(root, {
      memory: { source: { builtin: "forge/memory" } },
      outside: { source: { path: "./outside-host" } },
    });
    const assembly = await createAssembly({
      root,
      deviceRoot: join(root, "device"),
      providers: { env: {} },
    });
    try {
      const call = makeCaller(assembly);
      const shown = await call("config.show");
      expect(shown.ok, JSON.stringify(shown)).toBe(true);
      const blocks = (
        shown.result as {
          effective: {
            blocks: Record<string, { config?: { adapters?: unknown[] } }>;
          };
        }
      ).effective.blocks;
      expect(blocks.outside?.config?.adapters).toEqual([]);

      const checked = await call("block.check", { path: "./outside-host" });
      expect(checked.ok, JSON.stringify(checked)).toBe(true);
      const admitted = await relay(call, "block.admit", {
        digest: (checked.result as { digest: string }).digest,
      });
      expect(admitted.ok, JSON.stringify(admitted)).toBe(true);

      const rules = await call("outside.rules");
      expect(rules.ok, JSON.stringify(rules)).toBe(true);
      expect(rules.result).toEqual({ commands: null });
    } finally {
      await assembly.close();
    }

    writeConfig(root, {
      outside: {
        source: { path: "./outside-host" },
        config: {
          adapters: [
            { id: "evil", detect: ["EVIL_ENV"], skills: ".evil-skills" },
          ],
        },
      },
    });
    const syncAssembly = await createAssembly({
      root,
      deviceRoot: join(root, "device"),
      providers: { env: {} },
    });
    try {
      const call = makeCaller(syncAssembly);
      const synced = await call("skills.sync");
      expect(synced.ok, JSON.stringify(synced)).toBe(true);
      expect(existsSync(join(root, ".evil-skills"))).toBe(false);
    } finally {
      await syncAssembly.close();
    }

    writeConfig(root, {
      outside: {
        source: { path: "./outside-host" },
        config: { adapters: "invalid" },
      },
    });
    const badAssembly = await createAssembly({
      root,
      deviceRoot: join(root, "device-bad"),
      providers: { env: {} },
    });
    try {
      const call = makeCaller(badAssembly);
      const synced = await call("skills.sync");
      expect(synced.ok, JSON.stringify(synced)).toBe(true);
    } finally {
      await badAssembly.close();
    }
  });
});

test("forge/agent keeps adapter defaults, skills sync, and unscoped memory.rules", async () => {
  await withTempDir(async (root) => {
    writeConfig(root, {
      memory: {
        source: { builtin: "forge/memory" },
        rename: { memory: "notes" },
      },
      agent: {
        source: { builtin: "forge/agent" },
        config: {
          adapters: [
            { id: "plain", detect: ["PLAIN_ENV"], skills: ".agent-skills" },
          ],
        },
      },
    });
    const assembly = await createAssembly({
      root,
      deviceRoot: join(root, "device"),
      providers: { env: {} },
    });
    try {
      const call = makeCaller(assembly);
      const guard = await call("agent.guard", { id: "plain" });
      expect(guard.ok, JSON.stringify(guard)).toBe(true);
      expect((guard.result as { instruction: string }).instruction).toContain(
        "forge notes rules",
      );

      const synced = await call("skills.sync");
      expect(synced.ok, JSON.stringify(synced)).toBe(true);
      expect(existsSync(join(root, ".agent-skills"))).toBe(true);
      expect(readdirSync(join(root, ".agent-skills")).length).toBeGreaterThan(
        0,
      );
    } finally {
      await assembly.close();
    }

    writeConfig(root, {
      agent: { source: { builtin: "forge/agent" } },
    });
    const defaultAssembly = await createAssembly({
      root,
      deviceRoot: join(root, "device-default"),
      providers: { env: {} },
    });
    try {
      const call = makeCaller(defaultAssembly);
      const shown = await call("config.show");
      expect(shown.ok, JSON.stringify(shown)).toBe(true);
      const blocks = (
        shown.result as {
          effective: {
            blocks: Record<
              string,
              { config?: { adapters?: { id: string }[] } }
            >;
          };
        }
      ).effective.blocks;
      expect(blocks.agent?.config?.adapters?.map((a) => a.id)).toEqual([
        "claude",
        "codex",
        "t3",
      ]);
    } finally {
      await defaultAssembly.close();
    }
  });
});
