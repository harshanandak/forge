import { expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssembly } from "../../src/assembly/index.ts";
import {
  PROJECT_MANIFEST,
  initProjectManifest,
  projectManifestExists,
  readProjectManifest,
} from "../../src/assembly/project-manifest.ts";
import { runUp, type UpDeps } from "../../src/assembly/up.ts";
import { fakeProcess } from "../adapters/process/fake-process.ts";

setDefaultTimeout(30_000);

function tempRepo(): { root: string; close: () => void } {
  const root = mkdtempSync(join(tmpdir(), "forge-up-"));
  return {
    root,
    close: () => rmSync(root, { recursive: true, force: true }),
  };
}

function makeDeps(root: string, overrides: Partial<UpDeps> = {}): UpDeps {
  const configPath = join(root, ".forge", "config.yaml");
  const skillsPath = join(root, ".agents", "skills", "forge-loop", "SKILL.md");
  return {
    showConfig: () =>
      Promise.resolve({
        configured: existsSync(configPath),
        valid: true,
        problems: [],
      }),
    detect: () => {},
    importTemplate: (template) => {
      mkdirSync(join(root, ".forge"), { recursive: true });
      writeFileSync(
        configPath,
        `schemaVersion: forge.config/1\ntemplate: ${template}\n`,
      );
      return Promise.resolve();
    },
    manifestExists: () => projectManifestExists(root),
    readManifest: () => readProjectManifest(root),
    approveAndInitManifest: (name) =>
      Promise.resolve(initProjectManifest(root, name)),
    isCloudBound: () => existsSync(join(root, ".forge", "cloud.json")),
    localStoreExists: () => existsSync(join(root, ".forge", "state.sqlite")),
    checkLocalStore: () => Promise.resolve(undefined),
    hasSkillsTargets: () => true,
    syncSkills: () => {
      mkdirSync(join(root, ".agents", "skills", "forge-loop"), {
        recursive: true,
      });
      writeFileSync(skillsPath, "synced\n");
      return Promise.resolve({ ok: true, detail: "skills synced" });
    },
    reconcile: () => Promise.resolve({ ready: true, blocks: [] }),
    ...overrides,
  };
}

test("forge up initializes config, project manifest, and skills in a fresh repo and is idempotent on rerun", async () => {
  const repo = tempRepo();
  try {
    const first = await runUp(makeDeps(repo.root), { name: "demo-app" });
    expect(first.ready).toBe(true);
    expect(first.storage).toBe("local");
    expect(first.next).toEqual([]);
    expect(first.projectId).toBeString();
    expect(existsSync(join(repo.root, ".forge", "config.yaml"))).toBe(true);
    expect(existsSync(join(repo.root, PROJECT_MANIFEST))).toBe(true);
    expect(
      existsSync(
        join(repo.root, ".agents", "skills", "forge-loop", "SKILL.md"),
      ),
    ).toBe(true);
    const configBefore = readFileSync(
      join(repo.root, ".forge", "config.yaml"),
      "utf8",
    );
    const manifestBefore = readProjectManifest(repo.root);
    const second = await runUp(makeDeps(repo.root), { name: "other-name" });
    expect(second.ready).toBe(true);
    expect(second.projectId).toBe(manifestBefore?.id);
    expect(second.steps.find((s) => s.id === "config")?.status).toBe("skipped");
    expect(second.steps.find((s) => s.id === "manifest")?.status).toBe(
      "skipped",
    );
    expect(readFileSync(join(repo.root, ".forge", "config.yaml"), "utf8")).toBe(
      configBefore,
    );
    expect(readProjectManifest(repo.root)).toEqual(manifestBefore);
  } finally {
    repo.close();
  }
});

test("forge up --dry-run plans setup steps without creating .forge files", async () => {
  const repo = tempRepo();
  try {
    const result = await runUp(makeDeps(repo.root), { dryRun: true });
    expect(result.ready).toBe(false);
    expect(existsSync(join(repo.root, ".forge"))).toBe(false);
    expect(existsSync(join(repo.root, ".agents"))).toBe(false);
    expect(result.steps.find((s) => s.id === "config")?.status).toBe("planned");
    expect(result.steps.find((s) => s.id === "manifest")?.status).toBe(
      "planned",
    );
    expect(result.steps.find((s) => s.id === "skills")?.status).toBe("planned");
  } finally {
    repo.close();
  }
});

test("forge up preserves existing config and reports custom blocks needing admission in next", async () => {
  const repo = tempRepo();
  try {
    const configPath = join(repo.root, ".forge", "config.yaml");
    mkdirSync(join(repo.root, ".forge"), { recursive: true });
    const original = "schemaVersion: forge.config/1\nblocks: {}\n";
    writeFileSync(configPath, original);
    const result = await runUp(
      makeDeps(repo.root, {
        reconcile: () =>
          Promise.resolve({
            ready: false,
            blocks: [
              {
                status: "admission_required",
                next: ["forge block admit sha256:abc"],
              },
            ],
          }),
      }),
      {},
    );
    expect(result.ready).toBe(false);
    expect(readFileSync(configPath, "utf8")).toBe(original);
    expect(result.steps.find((s) => s.id === "config")?.status).toBe("skipped");
    expect(result.steps.find((s) => s.id === "blocks")?.status).toBe(
      "needs_action",
    );
    expect(result.next).toEqual(["forge block admit sha256:abc"]);
  } finally {
    repo.close();
  }
});

test("forge up refuses to create a local store on a cloud-bound project", async () => {
  const repo = tempRepo();
  try {
    mkdirSync(join(repo.root, ".forge"), { recursive: true });
    writeFileSync(join(repo.root, ".forge", "cloud.json"), "{}\n");
    let localChecked = false;
    const result = await runUp(
      makeDeps(repo.root, {
        checkLocalStore: () => {
          localChecked = true;
          return Promise.resolve(undefined);
        },
      }),
      {},
    );
    expect(result.ready).toBe(true);
    expect(result.storage).toBe("cloud");
    expect(localChecked).toBe(false);
    expect(existsSync(join(repo.root, ".forge", "state.sqlite"))).toBe(false);
    expect(result.steps.find((s) => s.id === "storage")?.status).toBe(
      "skipped",
    );
  } finally {
    repo.close();
  }
});

test("forge up refuses invalid existing config and non-foreground catalog calls", async () => {
  const repo = tempRepo();
  try {
    let thrown: unknown;
    try {
      await runUp(
        makeDeps(repo.root, {
          showConfig: () =>
            Promise.resolve({
              configured: true,
              valid: false,
              problems: ["bad config field"],
            }),
        }),
        {},
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({
      error: { code: "CONFIG_INVALID", message: "bad config field" },
    });

    const assembly = await createAssembly({
      root: repo.root,
      deviceRoot: join(repo.root, "device"),
      project: true,
      providers: { processPort: fakeProcess([]), env: {} },
    });
    try {
      const entry = assembly.catalog
        .list("project.up")
        .find((item) => item.op === "project.up");
      expect(entry?.declaration).toMatchObject({
        cli: "up",
        foregroundOnly: true,
        callers: ["human"],
        effects: ["project:write", "skills:write"],
      });
      const refused = await assembly.catalog.invoke({
        schemaVersion: "forge.invocation/1",
        op: "project.up",
        input: {},
        caller: "human",
        context: {
          actor: { id: "owner", kind: "human" },
          project: { id: repo.root },
        },
        requestId: "up-non-fg",
      });
      expect(refused).toMatchObject({
        ok: false,
        error: { code: "FOREGROUND_REQUIRED" },
      });
    } finally {
      await assembly.close();
    }
  } finally {
    repo.close();
  }
});
