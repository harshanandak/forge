import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type Assembly,
  createAssembly,
  localCall,
} from "../../../src/assembly/index.ts";
import {
  PROJECT_MANIFEST,
  initProjectManifest,
  projectManifestExists,
  readProjectManifest,
} from "../../../src/assembly/project-manifest.ts";
import { shippedTemplates } from "../../../src/assembly/templates.ts";
import { runUp, type UpDeps } from "../../../src/assembly/up.ts";
import type { ShowResult } from "../../../src/core/config/index.ts";
import { validateTemplateDocument } from "../../../src/generated/validators.ts";
import { dispatch, record } from "../../../src/surface/dispatch.ts";
import { serveListed } from "../../support/shipped-blocks.ts";

const repo = resolve(import.meta.dirname, "../../..");
const HOME_BLOCKS = ["cloud", "memory", "serve", "work"];

type Call = (op: string, input?: object) => Promise<Record<string, unknown>>;

let stages: string | undefined;
let release: (() => void) | undefined;

beforeAll(() => {
  stages = mkdtempSync(join(tmpdir(), "forge-home-blocks-"));
  release = serveListed(HOME_BLOCKS, stages);
});

afterAll(() => {
  release?.();
  if (stages !== undefined) rmSync(stages, { recursive: true, force: true });
});

async function open<T>(
  root: string,
  run: (call: Call, assembly: Assembly) => Promise<T>,
): Promise<T> {
  const assembly = await createAssembly({
    root,
    deviceRoot: join(root, "device"),
  });
  const call: Call = async (op, input = {}) => {
    const result = await dispatch(
      assembly.catalog,
      op,
      input,
      localCall(assembly),
    );
    return { ...result, ...(record(result.result) ?? {}) };
  };
  try {
    return await run(call, assembly);
  } finally {
    await assembly.close();
  }
}

function tempDir(prefix: string): { root: string; close: () => void } {
  const root = mkdtempSync(join(tmpdir(), prefix));
  return { root, close: () => rmSync(root, { recursive: true, force: true }) };
}

function upDeps(root: string, call: Call): UpDeps {
  const configPath = join(root, ".forge", "config.yaml");
  return {
    showConfig: async () => {
      const shown = await call("config.show");
      return {
        configured: existsSync(configPath),
        valid: shown.ok === true && shown.valid !== false,
        problems: Array.isArray(shown.problems)
          ? shown.problems.filter((p): p is string => typeof p === "string")
          : [],
      };
    },
    validateTemplate: async (template) => {
      const shown = await call("template.show", { template });
      if (shown.ok !== true || shown.template === null)
        throw new Error(`missing template ${template}`);
    },
    importTemplate: async (template) => {
      const imported = await call("template.import", { template });
      if (imported.ok !== true) throw new Error(`failed to import ${template}`);
    },
    manifestExists: () => projectManifestExists(root),
    readManifest: () => readProjectManifest(root),
    approveManifest: () => Promise.resolve(),
    initManifest: (name) => initProjectManifest(root, name),
    isCloudBound: () => false,
    localStoreExists: () => false,
    checkLocalStore: () => Promise.resolve(undefined),
    hasSkillsTargets: () => false,
    syncSkills: () => Promise.resolve({ ok: true, detail: "none" }),
    reconcile: () => Promise.resolve({ ready: true, blocks: [] }),
  };
}

test("home template validates, ships without skills or agents, and is listed in package files", () => {
  const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as {
    files: string[];
  };
  expect(pkg.files).toContain("templates");
  const dir = join(repo, "templates", "home");
  expect(readdirSync(dir)).toEqual(["forge.template.json"]);
  const raw: unknown = JSON.parse(
    readFileSync(join(dir, "forge.template.json"), "utf8"),
  );
  const checked = validateTemplateDocument(raw);
  expect(checked.ok).toBe(true);
  const shipped = shippedTemplates().get("home");
  expect(shipped).toMatchObject({ id: "forge/home", version: "0.1.0" });
  expect(Object.keys(shipped?.config.blocks ?? {}).sort()).toEqual(HOME_BLOCKS);
}, 30_000);

test("home template imports into an empty project and enables only the four blocks", async () => {
  const dir = tempDir("forge-home-import-");
  try {
    await open(dir.root, async (call) => {
      const imported = await call("template.import", { template: "home" });
      expect(imported).toMatchObject({
        ok: true,
        template: "forge/home@0.1.0",
      });
      const shown = await call("config.show");
      const instances = (shown.instances as { name: string }[]).map(
        (i) => i.name,
      );
      expect(instances.sort()).toEqual(HOME_BLOCKS);
      const removed = await call("template.remove", {
        template: "home",
        expectRevision: String(shown.revision),
      });
      expect(removed).toMatchObject({
        ok: true,
        removed: imported.added,
        kept: [],
      });
    });
  } finally {
    dir.close();
  }
}, 30_000);

test("importing home into an existing config preserves existing blocks and settings", async () => {
  const dir = tempDir("forge-home-existing-");
  try {
    mkdirSync(join(dir.root, ".forge"));
    writeFileSync(
      join(dir.root, ".forge", "config.yaml"),
      [
        "schemaVersion: forge.config/1",
        "blocks:",
        "  work:",
        "    source: { builtin: forge/work }",
        "    config:",
        "      claimTtlSeconds: 7200",
        "  memory:",
        "    source: { builtin: forge/memory }",
        "    config:",
        "      conflictThreshold: 2.5",
        "",
      ].join("\n"),
    );
    await open(dir.root, async (call) => {
      const before = await call("config.show");
      const imported = await call("template.import", {
        template: "home",
        expectRevision: String(before.revision),
      });
      expect(imported).toMatchObject({
        ok: true,
        template: "forge/home@0.1.0",
        added: ["/blocks/cloud/source", "/blocks/serve/source"],
        shared: ["/blocks/memory/source", "/blocks/work/source"],
      });
      const after = await call("config.show");
      expect(after.effective).toMatchObject({
        blocks: {
          work: { config: { claimTtlSeconds: 7200 } },
          memory: { config: { conflictThreshold: 2.5 } },
          serve: { source: { builtin: "forge/serve" } },
          cloud: { source: { builtin: "forge/cloud" } },
        },
      });
    });
  } finally {
    dir.close();
  }
}, 30_000);

test("up with home is repeatable and keeps a copied project manifest on a second computer", async () => {
  const firstDir = tempDir("forge-home-up-first-");
  const secondDir = tempDir("forge-home-up-second-");
  try {
    await open(firstDir.root, async (call) => {
      const deps = upDeps(firstDir.root, call);
      const first = await runUp(deps, { template: "home" });
      expect(first.ready).toBe(true);
      expect(first.projectId).toBeString();
      const configBefore = readFileSync(
        join(firstDir.root, ".forge", "config.yaml"),
        "utf8",
      );
      const second = await runUp(deps, { template: "home" });
      expect(second.ready).toBe(true);
      expect(second.projectId).toBe(first.projectId);
      expect(second.steps.find((s) => s.id === "config")?.status).toBe(
        "skipped",
      );
      expect(second.steps.find((s) => s.id === "manifest")?.status).toBe(
        "skipped",
      );
      expect(
        readFileSync(join(firstDir.root, ".forge", "config.yaml"), "utf8"),
      ).toBe(configBefore);
    });
    mkdirSync(join(secondDir.root, ".forge"));
    const copied = readFileSync(join(firstDir.root, PROJECT_MANIFEST), "utf8");
    writeFileSync(join(secondDir.root, PROJECT_MANIFEST), copied);
    const firstId = readProjectManifest(firstDir.root)?.id;
    await open(secondDir.root, async (call) => {
      const second = await runUp(upDeps(secondDir.root, call), {
        template: "home",
      });
      expect(second.ready).toBe(true);
      expect(second.projectId).toBe(firstId);
      expect(second.steps.find((s) => s.id === "manifest")?.status).toBe(
        "skipped",
      );
      const shown = await call("config.show");
      const instances = (shown.instances as { name: string }[]).map(
        (i) => i.name,
      );
      expect(instances.sort()).toEqual(HOME_BLOCKS);
    });
  } finally {
    firstDir.close();
    secondDir.close();
  }
}, 30_000);

test("home hints cover serve and remote commands only and adapt to existing configs", () => {
  const templates = shippedTemplates();
  for (const op of [
    "serve.",
    "serve.up",
    "serve.start",
    "serve.device",
    "serve.device.mint",
    "remote.",
    "remote.connect",
    "remote.status",
  ])
    expect(templates.hint(op, "human")).toEqual({
      template: "home",
      command: "forge up --template home",
    });
  const configured: ShowResult = {
    configured: true,
    valid: true,
    file: ".forge/config.yaml",
    revision: "sha256:rev-1",
    instances: [],
    templates: [],
    values: [],
    ignored: [],
    problems: [],
    excluded: [],
    effective: {},
  };
  expect(templates.hint("serve.up", "human", false, configured)).toEqual({
    template: "home",
    command: "forge template import home --expect-revision sha256:rev-1",
  });
  expect(templates.hint("remote.connect", "human", false, configured)).toEqual({
    template: "home",
    command: "forge template import home --expect-revision sha256:rev-1",
  });
  for (const op of ["serve.bogus", "remote.bogus", "auth.login", "nope.run"])
    expect(templates.hint(op, "human")).toBeUndefined();
}, 30_000);
