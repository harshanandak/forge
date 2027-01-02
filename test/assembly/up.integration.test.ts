import { expect, test } from "bun:test";
import {
  cpSync,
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
import { isUpCommand } from "../../src/assembly/up-command.ts";
import {
  buildUpDeps,
  runUp,
  type UpDeps,
  type UpResult,
} from "../../src/assembly/up.ts";
import {
  ForgeFailure,
  foregroundRequired,
} from "../../src/contract/failure.ts";
import { fakeProcess } from "../adapters/process/fake-process.ts";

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
    validateTemplate: () => Promise.resolve(),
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
    approveManifest: () => Promise.resolve(),
    initManifest: (name) => initProjectManifest(root, name),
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
}, 30_000);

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
}, 30_000);

test("forge up rejects an unknown template before approval even in check mode", async () => {
  const repo = tempRepo();
  try {
    const deps = makeDeps(repo.root, {
      validateTemplate: (name) => {
        throw new Error(`unknown ${name}`);
      },
      approveManifest: () => {
        throw new Error("asked for approval");
      },
    });
    for (const check of [false, true])
      await expect(runUp(deps, { template: "nope", check })).rejects.toThrow(
        "unknown nope",
      );
    expect(existsSync(join(repo.root, ".forge"))).toBe(false);
  } finally {
    repo.close();
  }
}, 30_000);

test("forge up asks approval before writing anything so refusal leaves no files", async () => {
  const repo = tempRepo();
  try {
    let thrown: unknown;
    try {
      await runUp(
        makeDeps(repo.root, {
          approveManifest: () =>
            Promise.reject(
              new ForgeFailure({
                code: "APPROVAL_REQUIRED",
                message: "Owner approval required",
                retry: "never",
              }),
            ),
        }),
        { name: "demo-app" },
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({
      error: { code: "APPROVAL_REQUIRED" },
    });
    expect(existsSync(join(repo.root, ".forge", "config.yaml"))).toBe(false);
    expect(existsSync(join(repo.root, PROJECT_MANIFEST))).toBe(false);
    expect(existsSync(join(repo.root, ".forge"))).toBe(false);
  } finally {
    repo.close();
  }
}, 30_000);

test("forge up hides project paths in template import and storage errors", async () => {
  const repo = tempRepo();
  try {
    mkdirSync(join(repo.root, ".forge"), { recursive: true });
    const deps = buildUpDeps({
      manifestRoot: repo.root,
      stateRoot: repo.root,
      runOp: (op) =>
        Promise.resolve(
          op === "template.import"
            ? {
                ok: false,
                op,
                status: "FAIL",
                warnings: [],
                error: {
                  code: "INPUT_INVALID",
                  message: "Invalid " + repo.root + "/template.yaml",
                  retry: "never",
                },
              }
            : op === "config.show"
              ? {
                  ok: true,
                  op,
                  status: "OK",
                  result: { configured: true, valid: true, problems: [] },
                  warnings: [],
                }
              : {
                  ok: true,
                  op,
                  status: "OK",
                  result: { ready: true, blocks: [] },
                  warnings: [],
                },
        ),
      approve: () => Promise.resolve(),
      isCloudBound: () => false,
      checkLocalStore: () =>
        Promise.reject(
          new ForgeFailure({
            code: "STORE_BUSY",
            message: `Project ${repo.root}: SQLITE_BUSY: database is locked by another process; close ${repo.root.replaceAll("\\", "/")}/.forge/state.sqlite`,
            repair: "Close the other Forge process, or run forge store reinit.",
            retry: "safe",
          }),
        ),
      hasSkillsTargets: () => false,
      checkCancelled: () => {},
    });
    initProjectManifest(repo.root);
    await expect(deps.importTemplate("broken")).rejects.toThrow(
      "Invalid [project]/template.yaml",
    );
    const result = await runUp(deps, {});
    expect(result.ready).toBe(false);
    expect(result.steps.find((s) => s.id === "storage")).toEqual({
      id: "storage",
      status: "needs_action",
      detail:
        "Project [project]: SQLITE_BUSY: database is locked by another process; close [project]/.forge/state.sqlite",
    });
    expect(result.next).toEqual([]);
  } finally {
    repo.close();
  }
}, 30_000);

test("forge up reports skipped skills and block next steps, and hides template paths", async () => {
  const repo = tempRepo();
  try {
    initProjectManifest(repo.root);
    const skipped = `left alone because Forge did not write them: ${repo.root}/.agents/skills/mine`;
    const next = ["forge block admit sha256:abc"];
    const deps = buildUpDeps({
      manifestRoot: repo.root,
      stateRoot: repo.root,
      runOp: (op) =>
        Promise.resolve(
          op === "block.reconcile"
            ? {
                ok: false,
                op,
                status: "INCOMPLETE",
                result: {
                  ready: false,
                  blocks: [{ status: "admission_required", next }],
                },
                error: {
                  code: "BLOCKS_NOT_READY",
                  message: "Follow the next steps in result.blocks.",
                  retry: "never",
                },
                warnings: [],
              }
            : {
                ok: true,
                op,
                status: "OK",
                result: { configured: false },
                warnings:
                  op === "skills.sync"
                    ? [{ code: "SKILLS_SKIPPED", message: skipped }]
                    : [],
              },
        ),
      approve: () => Promise.resolve(),
      isCloudBound: () => false,
      checkLocalStore: () => Promise.resolve(),
      hasSkillsTargets: () => true,
      checkCancelled: () => {},
    });
    const template = join(repo.root, "private template.yaml");
    const result = await runUp(deps, { template });
    const step = (id: string) => result.steps.find((item) => item.id === id);
    expect(step("config")?.detail).toBe("imported the given template");
    expect(step("skills")).toEqual({
      id: "skills",
      status: "needs_action",
      detail:
        "left alone because Forge did not write them: [project]/.agents/skills/mine",
    });
    expect(step("blocks")?.detail).toBe("custom blocks require action");
    expect(result.ready).toBe(false);
    expect(result.next).toEqual(["forge skills sync", ...next]);
    const planned = await runUp(deps, { template, check: true });
    expect(JSON.stringify(planned)).not.toContain("private template");
  } finally {
    repo.close();
  }
}, 30_000);

test("forge up reports the real block reconcile failure message", async () => {
  const repo = tempRepo();
  try {
    const result = await runUp(
      makeDeps(repo.root, {
        reconcile: () =>
          Promise.resolve({
            ready: false,
            error: "trust database is unreadable",
            blocks: [],
          }),
      }),
      {},
    );
    expect(result.ready).toBe(false);
    expect(result.steps.find((s) => s.id === "blocks")).toEqual({
      id: "blocks",
      status: "needs_action",
      detail: "trust database is unreadable",
    });
    expect(result.next).toEqual([]);
  } finally {
    repo.close();
  }
}, 30_000);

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
}, 30_000);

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
}, 30_000);

test("isUpCommand handles plain up, leading flags, --input values, --, and other commands", () => {
  expect(isUpCommand(["up"])).toBe(true);
  for (const flag of ["--project", "--format", "--request-id"]) {
    expect(isUpCommand([flag, "value", "up"])).toBe(true);
    expect(isUpCommand([flag, "up", "status"])).toBe(false);
  }
  expect(isUpCommand(["project.up"])).toBe(true);
  expect(isUpCommand(["--check", "up"])).toBe(true);
  expect(isUpCommand(["--dry-run", "--input", '{"name":"x"}', "up"])).toBe(
    true,
  );
  expect(isUpCommand(["--input=up", "status"])).toBe(false);
  expect(isUpCommand(["--input", "up", "status"])).toBe(false);
  expect(isUpCommand(["--", "up"])).toBe(true);
  expect(isUpCommand(["--", "project.up"])).toBe(true);
  expect(isUpCommand(["--", "issue", "up"])).toBe(false);
  expect(isUpCommand(["issue", "create", "up"])).toBe(false);
  expect(isUpCommand(["catalog", "describe", "up"])).toBe(false);
  expect(isUpCommand([])).toBe(false);
}, 30_000);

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
      error: { code: "INPUT_INVALID", message: "bad config field" },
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
        error: { code: "UNAVAILABLE", message: foregroundRequired.message },
      });
    } finally {
      await assembly.close();
    }
  } finally {
    repo.close();
  }
}, 30_000);

function invokeUp(root: string, ...args: string[]) {
  const folder = () => mkdtempSync(join(root, "home-"));
  const child = Bun.spawnSync({
    cmd: [
      "node",
      join(import.meta.dir, "../../dist/bin/forge.js"),
      "up",
      ...args,
      "--json",
    ],
    cwd: root,
    env: {
      ...process.env,
      HOME: folder(),
      FORGE_HOME: folder(),
      FORGE_DEVICE_ROOT: folder(),
    },
  });
  return {
    code: child.exitCode,
    envelope: JSON.parse(child.stdout.toString()) as { result: UpResult },
  };
}

test("forge up installs delivery skills from the template config", () => {
  const repo = tempRepo();
  try {
    initProjectManifest(repo.root);
    writeFileSync(
      join(repo.root, "package.json"),
      JSON.stringify({
        packageManager: "npm@10.0.0",
        scripts: { test: "node --test" },
      }),
    );
    const { envelope } = invokeUp(repo.root);
    expect(
      envelope.result.steps.find((step) => step.id === "skills")?.status,
    ).toBe("done");
    expect(
      existsSync(
        join(repo.root, ".agents", "skills", "forge-loop", "SKILL.md"),
      ),
    ).toBe(true);
  } finally {
    repo.close();
  }
}, 30_000);

test("forge up --check exits incomplete until setup is done, and writes nothing", () => {
  const repo = tempRepo();
  try {
    const step = (envelope: { result: UpResult }, id: string) =>
      envelope.result.steps.find((item) => item.id === id)?.status;
    for (const flags of [[], ["--check"]])
      expect(
        invokeUp(repo.root, "--template", "nope", ...flags).envelope,
      ).toMatchObject({
        ok: false,
        error: {
          code: "INPUT_INVALID",
          message: "no installed template is named nope",
        },
      });
    const fresh = invokeUp(repo.root, "--check");
    expect(fresh.code).toBe(2);
    expect(fresh.envelope).toMatchObject({
      ok: false,
      status: "INCOMPLETE",
      result: { ready: false },
    });
    expect(existsSync(join(repo.root, ".forge"))).toBe(false);
    expect(invokeUp(repo.root, "--dry-run").code).toBe(0);

    initProjectManifest(repo.root);
    writeFileSync(
      join(repo.root, "package.json"),
      JSON.stringify({
        packageManager: "npm@10.0.0",
        scripts: { test: "node --test" },
      }),
    );
    invokeUp(repo.root);
    const skill = join(repo.root, ".agents/skills/forge-loop/SKILL.md");
    const synced = readFileSync(skill, "utf8");
    const ready = invokeUp(repo.root, "--check");
    expect(step(ready.envelope, "skills")).toBe("done");
    expect(ready.code).toBe(0);

    rmSync(skill);
    const stale = invokeUp(repo.root, "--check");
    expect(stale.code).toBe(2);
    expect(step(stale.envelope, "skills")).toBe("needs_action");
    expect(stale.envelope.result.next).toContain("forge skills sync");
    expect(existsSync(skill)).toBe(false);
    invokeUp(repo.root);
    expect(readFileSync(skill, "utf8")).toBe(synced);
  } finally {
    repo.close();
  }
}, 60_000);

test("forge up keeps the admission receipt and exits incomplete", () => {
  const repo = tempRepo();
  try {
    initProjectManifest(repo.root);
    cpSync(
      join(import.meta.dir, "../../examples/hello-block"),
      join(repo.root, "hello"),
      { recursive: true },
    );
    writeFileSync(
      join(repo.root, ".forge/config.yaml"),
      "schemaVersion: forge.config/1\nblocks:\n  hello:\n    source:\n      path: ./hello\n",
    );
    for (const args of [["--check"], []]) {
      const { code, envelope } = invokeUp(repo.root, ...args);
      expect(
        envelope.result.next.some((command) => command.includes("admit")),
      ).toBe(true);
      expect(
        envelope.result.steps.find((step) => step.id === "blocks")?.status,
      ).toBe("needs_action");
      expect(code).toBe(2);
      expect(envelope).toMatchObject({
        ok: false,
        status: "INCOMPLETE",
        result: {
          ready: false,
          storage: "local",
        },
      });
    }
  } finally {
    repo.close();
  }
}, 30_000);

test("forge up --check reports a damaged local store and leaves it alone", () => {
  const repo = tempRepo();
  try {
    initProjectManifest(repo.root);
    writeFileSync(
      join(repo.root, ".forge/config.yaml"),
      "schemaVersion: forge.config/1\nblocks: {}\n",
    );
    const store = join(repo.root, ".forge/state.sqlite");
    writeFileSync(store, "not a database");
    const { code, envelope } = invokeUp(repo.root, "--check");
    expect(
      envelope.result.steps.find((step) => step.id === "storage")?.status,
    ).toBe("needs_action");
    expect(code).toBe(2);
    expect(readFileSync(store, "utf8")).toBe("not a database");
  } finally {
    repo.close();
  }
}, 30_000);

test("forge up --check keeps the selected template in the next step", async () => {
  const repo = tempRepo();
  try {
    const next = async (template: string) =>
      (await runUp(makeDeps(repo.root), { template, check: true })).next[0];
    expect(await next("templates/custom.yaml")).toBe(
      "forge up --template templates/custom.yaml",
    );
    expect(await next("@publisher/custom")).toBe(
      'forge up --template "@publisher/custom"',
    );
    expect(await next("templates/my custom.yaml")).toBe(
      'forge up --template "templates/my custom.yaml"',
    );
    expect(await next("templates\\custom.yaml")).toBe(
      'forge up --template "templates\\custom.yaml"',
    );
    expect(await next("templates\\\\custom.yaml")).toBe(
      "Run forge up with the same template",
    );
    expect(await next("--starter.yaml")).toBe(
      "forge up --template ./--starter.yaml",
    );
    expect(await next("unsafe\nname")).toBe(
      "Run forge up with the same template",
    );
    expect(await next(join(repo.root, "private.yaml"))).toBe(
      "Run forge up with the same template",
    );
  } finally {
    repo.close();
  }
}, 30_000);

test("forge up --check plans the same storage step a real run reports", async () => {
  const repo = tempRepo();
  try {
    initProjectManifest(repo.root);
    expect((await runUp(makeDeps(repo.root), { check: true })).next).toContain(
      "forge up",
    );
    const storage = async (check: boolean) =>
      (await runUp(makeDeps(repo.root), { check })).steps.find(
        (step) => step.id === "storage",
      );
    const planned = await storage(true);
    expect(planned?.status).toBe("skipped");
    expect(await storage(false)).toEqual(planned);
  } finally {
    repo.close();
  }
}, 30_000);

test("forge up keeps block guidance when skills also need action", async () => {
  const repo = tempRepo();
  try {
    const result = await runUp(
      makeDeps(repo.root, {
        syncSkills: () => Promise.resolve({ ok: false, detail: "blocked" }),
        reconcile: () =>
          Promise.resolve({
            ready: false,
            blocks: [{ status: "invalid", next: [] }],
          }),
      }),
      {},
    );
    expect(result.next).toEqual(["forge skills sync", "forge block reconcile"]);
  } finally {
    repo.close();
  }
}, 30_000);

test("forge up keeps the project folder out of configuration errors", () => {
  const repo = tempRepo();
  try {
    initProjectManifest(repo.root);
    writeFileSync(
      join(repo.root, ".forge/config.yaml"),
      "schemaVersion: forge.config/1\n",
    );
    const { code, envelope } = invokeUp(repo.root, "--check");
    expect(code).toBe(6);
    const text = JSON.stringify(envelope);
    expect(text).toContain("blocks: missing required field");
    expect(text).not.toContain(JSON.stringify(repo.root).slice(1, -1));
  } finally {
    repo.close();
  }
}, 30_000);

test("forge up adds Node script and import guidance for missing default delivery commands and leaves other errors unchanged", async () => {
  const repo = tempRepo();
  try {
    const example =
      'Example (replace the value with your project\'s setting):\n    forge config apply --patch \'[{"op":"set","path":"/blocks/check/config/commands","value":{"test":"<cmd>"}}]\' --expect-revision rev-1';
    const makeDepsForError = (
      code: string,
      pointer: string,
      repair: string,
      message: string,
    ) =>
      buildUpDeps({
        manifestRoot: repo.root,
        stateRoot: repo.root,
        runOp: (op) =>
          Promise.resolve(
            op === "template.import"
              ? {
                  ok: false,
                  op,
                  status: "FAIL",
                  warnings: [],
                  error: { code, pointer, repair, message, retry: "never" },
                }
              : {
                  ok: true,
                  op,
                  status: "OK",
                  result: { configured: false, ready: true, blocks: [] },
                  warnings: [],
                },
          ),
        approve: () => Promise.resolve(),
        isCloudBound: () => false,
        checkLocalStore: () => Promise.resolve(),
        hasSkillsTargets: () => false,
        checkCancelled: () => {},
      });
    const catchFailure = async (fn: () => Promise<void>) => {
      try {
        await fn();
      } catch (error) {
        return error;
      }
      throw new Error("expected ForgeFailure");
    };

    const guided = await catchFailure(() =>
      makeDepsForError(
        "INPUT_INVALID",
        "/blocks/check/config/commands",
        example,
        `blocks.check needs commands in ${repo.root}`,
      ).importTemplate("delivery"),
    );
    expect(guided).toMatchObject({
      error: {
        code: "INPUT_INVALID",
        pointer: "/blocks/check/config/commands",
        message: "blocks.check needs commands in [project]",
      },
    });
    const guidedRepair = (guided as ForgeFailure).error.repair ?? "";
    expect(guidedRepair).toContain(example);
    expect(guidedRepair).toContain("packageManager");
    expect(guidedRepair).toContain("package.json");
    expect(guidedRepair).toContain("lockfile");
    expect(guidedRepair).toContain(
      "forge template import delivery --expect-revision <revision>",
    );
    expect(guidedRepair).toContain("config apply");
    expect(guidedRepair).toContain("keeps an existing config");
    expect(guidedRepair).not.toContain("found scripts in");

    const withoutRepair = await catchFailure(() =>
      buildUpDeps({
        manifestRoot: repo.root,
        stateRoot: repo.root,
        runOp: (op) =>
          Promise.resolve({
            ok: false,
            op,
            status: "FAIL",
            warnings: [],
            error: {
              code: "INPUT_INVALID",
              pointer: "/blocks/check/config/commands",
              message: "blocks.check needs commands",
              retry: "never",
            },
          }),
        approve: () => Promise.resolve(),
        isCloudBound: () => false,
        checkLocalStore: () => Promise.resolve(),
        hasSkillsTargets: () => false,
        checkCancelled: () => {},
      }).importTemplate("delivery"),
    );
    expect((withoutRepair as ForgeFailure).error.repair).toContain(
      "forge template import delivery --expect-revision <revision>",
    );

    const otherCases = [
      {
        template: "delivery",
        code: "INPUT_INVALID",
        pointer: "/blocks/check/config/other",
        repair: "other repair",
      },
      {
        template: "delivery",
        code: "CONFLICT",
        pointer: "/blocks/check/config/commands",
        repair: "conflict repair",
      },
      {
        template: "custom",
        code: "INPUT_INVALID",
        pointer: "/blocks/check/config/commands",
        repair: "custom repair",
      },
    ];
    for (const item of otherCases) {
      const unchanged = await catchFailure(() =>
        makeDepsForError(
          item.code,
          item.pointer,
          item.repair,
          "unchanged error",
        ).importTemplate(item.template),
      );
      expect(unchanged).toMatchObject({
        error: {
          code: item.code,
          pointer: item.pointer,
          message: "unchanged error",
          repair: item.repair,
        },
      });
    }

    const configPath = join(repo.root, ".forge", "config.yaml");
    mkdirSync(join(repo.root, ".forge"), { recursive: true });
    const existing = "schemaVersion: forge.config/1\nblocks: {}\n";
    writeFileSync(configPath, existing);
    let imported = false;
    const kept = await runUp(
      makeDeps(repo.root, {
        importTemplate: () => {
          imported = true;
          return Promise.resolve();
        },
      }),
      {},
    );
    expect(imported).toBe(false);
    expect(kept.steps.find((s) => s.id === "config")?.status).toBe("skipped");
    expect(readFileSync(configPath, "utf8")).toBe(existing);
  } finally {
    repo.close();
  }
}, 30_000);
