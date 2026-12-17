import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  lstatSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GENERATED_MARKER } from "../../../src/surface/skills.ts";
import { yamlConfigCodec } from "../../../src/adapters/config-yaml/index.ts";
import { DEFAULT_PARSE_LIMITS } from "../../../src/contract/untrusted.ts";
import { verifyReceipt } from "../../../src/blocks/check/index.ts";
import { parse } from "yaml";
import { spawnBudget } from "../../spawn-budget.ts";
import { copySeededRoot } from "../../seed-copy.ts";

const branchBin = resolve(import.meta.dirname, "../../../dist/bin/forge.js");

test("guide's declared check saves stdout and a broken command goes red", () => {
  fixture((root, cli) => {
    const recipe = readFileSync(
      resolve(
        import.meta.dirname,
        "../../../templates/delivery/verify-guide.md",
      ),
      "utf8",
    );
    const guide = recipe.match(/```markdown\n([\s\S]*?)```/)![1]!;
    const config = parse(recipe.match(/```yaml\n([\s\S]*?)```/)![1]!) as {
      blocks: { check: { config: { commands: Record<string, string> } } };
    };
    writeFileSync(join(root, ".forge/verify.md"), guide);
    mkdirSync(join(root, "scripts"));
    writeFileSync(
      join(root, "scripts/verify-cli-help.mjs"),
      'console.log("Usage: example [options]");\n',
    );
    const writeConfig = () =>
      writeFileSync(
        join(root, ".forge/config.yaml"),
        JSON.stringify({ schemaVersion: "forge.config/1", ...config }),
      );
    writeConfig();
    // Same 120 s declared below; the fixture's CLI calls keep their own 45 s bound.
    const budget = spawnBudget(120_000);
    const git = (...args: string[]) => {
      budget.run(`git ${args.join(" ")}`, "git", args, { cwd: root }, 0);
    };
    git("init", "--quiet");
    git("add", ".");
    git(
      "-c",
      "user.name=Forge Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--quiet",
      "-m",
      "fixture",
    );
    const run = () =>
      cli(["check", "run", "--input", '{"checks":["verify-cli-help"]}']);
    const passed = run();
    expect(passed.status, passed.stdout + passed.stderr).toBe(0);
    const green = JSON.parse(passed.stdout) as {
      result: { inputsDigest: string };
    };
    expect(verifyReceipt(green.result, green.result.inputsDigest)).toBe(true);
    expect(green).toMatchObject({
      ok: true,
      result: {
        status: "PASS",
        runs: [
          { name: "verify-cli-help", stdout: "Usage: example [options]\n" },
        ],
      },
    });
    config.blocks.check.config.commands["verify-cli-help"] =
      "node scripts/missing.mjs";
    writeConfig();
    const failed = run();
    expect(failed.status, failed.stdout + failed.stderr).toBe(1);
    const red = JSON.parse(failed.stdout) as {
      result: { inputsDigest: string };
    };
    expect(verifyReceipt(red.result, red.result.inputsDigest)).toBe(true);
    expect(red).toMatchObject({
      ok: false,
      status: "FAIL",
      result: {
        status: "FAIL",
        runs: [{ name: "verify-cli-help", status: "FAIL" }],
      },
    });
    config.blocks.check.config.commands["verify-cli-help"] =
      "forge-536-nonexistent-executable";
    writeConfig();
    const missing = run();
    expect(missing.status, missing.stdout + missing.stderr).toBe(2);
    const incomplete = JSON.parse(missing.stdout) as {
      result: { inputsDigest: string };
    };
    expect(
      verifyReceipt(incomplete.result, incomplete.result.inputsDigest),
    ).toBe(true);
    expect(incomplete).toMatchObject({
      ok: false,
      status: "INCOMPLETE",
      result: {
        status: "INCOMPLETE",
        runs: [
          { name: "verify-cli-help", status: "INCOMPLETE", executable: null },
        ],
      },
    });
    console.log(
      `guide PASS receipt: ${passed.stdout.trim()}\nguide FAIL receipt: ${failed.stdout.trim()}\nguide INCOMPLETE receipt: ${missing.stdout.trim()}`,
    );
  });
}, 120_000);

function fixture(
  run: (
    root: string,
    cli: (
      args: string[],
      bin?: string,
      session?: string,
    ) => SpawnSyncReturns<string>,
  ) => void,
  importBin = branchBin,
) {
  if (importBin === branchBin && seedProject !== undefined) {
    const sandbox = mkdtempSync(join(tmpdir(), "forge-agent-skills-"));
    const root = join(sandbox, "project");
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) =>
        /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|HOME|USERPROFILE)$/i.test(
          name,
        ),
      ),
    );
    env.FORGE_DAEMON = "0";
    env.FORGE_DEVICE_ROOT = join(sandbox, "device");
    const cli = (args: string[], bin = branchBin, session?: string) =>
      spawnSync(Bun.which("node")!, [bin, ...args], {
        cwd: root,
        env: { ...env, ...(session ? { FORGE_SESSION: session } : {}) },
        encoding: "utf8",
        windowsHide: true,
        timeout: 45_000,
      });
    try {
      seedInto(sandbox, root);
      run(root, cli);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
    return;
  }
  const sandbox = mkdtempSync(join(tmpdir(), "forge-agent-skills-"));
  const root = join(sandbox, "project");
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|HOME|USERPROFILE)$/i.test(
        name,
      ),
    ),
  );
  env.FORGE_DAEMON = "0";
  env.FORGE_DEVICE_ROOT = join(sandbox, "device");
  const cli = (args: string[], bin = branchBin, session?: string) =>
    spawnSync(Bun.which("node")!, [bin, ...args], {
      cwd: root,
      env: { ...env, ...(session ? { FORGE_SESSION: session } : {}) },
      encoding: "utf8",
      windowsHide: true,
      timeout: 45_000,
    });
  try {
    mkdirSync(root);
    writeFileSync(
      join(root, "package.json"),
      '{"name":"skills-fixture","scripts":{"test":"node --version"}}',
    );
    writeFileSync(join(root, "package-lock.json"), '{"lockfileVersion":3}');
    mkdirSync(join(root, ".forge"));
    writeFileSync(
      join(root, ".forge/config.yaml"),
      '{"schemaVersion":"forge.config/1","blocks":{}}',
    );
    const shown = cli(["config", "show"], importBin);
    expect(shown.status, shown.stdout).toBe(0);
    const revision = (
      JSON.parse(shown.stdout) as { result: { revision: string } }
    ).result.revision;
    const imported = cli(
      ["template", "import", "delivery", "--expect-revision", revision],
      importBin,
    );
    expect(imported.status, imported.stdout).toBe(0);
    run(root, cli);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}
let seedProject: string | undefined;
let seedSandbox: string | undefined;
beforeAll(() => {
  const sandbox = mkdtempSync(join(tmpdir(), "forge-agent-skills-"));
  seedSandbox = sandbox;
  const root = join(sandbox, "project");
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|HOME|USERPROFILE)$/i.test(
        name,
      ),
    ),
  );
  env.FORGE_DAEMON = "0";
  env.FORGE_DEVICE_ROOT = join(sandbox, "device");
  const cli = (args: string[]) =>
    spawnSync(Bun.which("node")!, [branchBin, ...args], {
      cwd: root,
      env,
      encoding: "utf8",
      windowsHide: true,
      timeout: 45_000,
    });
  mkdirSync(root);
  writeFileSync(
    join(root, "package.json"),
    '{"name":"skills-fixture","scripts":{"test":"node --version"}}',
  );
  writeFileSync(join(root, "package-lock.json"), '{"lockfileVersion":3}');
  mkdirSync(join(root, ".forge"));
  writeFileSync(
    join(root, ".forge/config.yaml"),
    '{"schemaVersion":"forge.config/1","blocks":{}}',
  );
  const shown = cli(["config", "show"]);
  expect(shown.status, shown.stdout).toBe(0);
  const revision = (
    JSON.parse(shown.stdout) as { result: { revision: string } }
  ).result.revision;
  const imported = cli([
    "template",
    "import",
    "delivery",
    "--expect-revision",
    revision,
  ]);
  expect(imported.status, imported.stdout).toBe(0);
  seedProject = root;
}, 120_000);
afterAll(() => {
  if (seedSandbox !== undefined)
    rmSync(seedSandbox, { recursive: true, force: true });
  seedSandbox = undefined;
  seedProject = undefined;
});
const builtAssembly = new URL(
  "../../../dist/src/assembly/index.js",
  import.meta.url,
).href;
const builtSurface = new URL(
  "../../../dist/src/surface/cli.js",
  import.meta.url,
).href;
async function runLocal(
  root: string,
  deviceRoot: string,
  args: string[],
  baseEnv: Record<string, string | undefined>,
) {
  const { createAssembly, localContext } = (await import(builtAssembly)) as {
    createAssembly: (options: Record<string, unknown>) => Promise<{
      catalog: unknown;
      close: () => Promise<void>;
      root: string;
      deviceRoot: string;
    }>;
    localContext: (
      assembly: { root: string; deviceRoot: string },
      actor: { kind: string; id: string },
    ) => Record<string, unknown>;
  };
  const { runCli } = (await import(builtSurface)) as {
    runCli: (
      catalog: unknown,
      argv: readonly string[],
      options: Record<string, unknown>,
    ) => Promise<{ envelope: unknown; stdout: string; exitCode: number }>;
  };
  const assembly = await createAssembly({
    root,
    deviceRoot,
    singleFlight: true,
    providers: { env: baseEnv },
  });
  try {
    const context = localContext(assembly, { kind: "human", id: "local-cli" });
    const response = await runCli(assembly.catalog, args, {
      caller: "human",
      context,
    });
    return { stdout: response.stdout, status: response.exitCode };
  } finally {
    await assembly.close();
  }
}
function seedInto(sandbox: string, root: string) {
  mkdirSync(join(sandbox, "device"));
  mkdirSync(root);
  copySeededRoot(seedProject!, root);
  expect(readFileSync(join(root, ".forge/config.yaml"), "utf8")).toContain(
    "forge.config/1",
  );
  expect(readFileSync(join(root, "package.json"), "utf8")).toContain(
    "skills-fixture",
  );
}
function spawnedSync(
  root: string,
  baseEnv: Record<string, string | undefined>,
  args: string[] = [],
) {
  return spawnSync(Bun.which("node")!, [branchBin, "skills", "sync", ...args], {
    cwd: root,
    env: baseEnv,
    encoding: "utf8",
    windowsHide: true,
    timeout: 45_000,
  });
}
function seededEnv(root: string) {
  const deviceRoot = join(root, "..", "device");
  const baseEnv: Record<string, string | undefined> = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|HOME|USERPROFILE)$/i.test(
        name,
      ),
    ),
  );
  baseEnv.FORGE_DAEMON = "0";
  baseEnv.FORGE_DEVICE_ROOT = deviceRoot;
  return { deviceRoot, baseEnv };
}
async function withSeededProject(
  use: (
    root: string,
    deviceRoot: string,
    baseEnv: Record<string, string | undefined>,
  ) => Promise<void>,
) {
  const sandbox = mkdtempSync(join(tmpdir(), "forge-agent-skills-"));
  const root = join(sandbox, "project");
  const { deviceRoot, baseEnv } = seededEnv(root);
  try {
    seedInto(sandbox, root);
    await use(root, deviceRoot, baseEnv);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

test.each(["PR open", "push"])(
  "built CLI hands the claim to a second session after the worker's %s stop",
  (stop) => {
    fixture((root, cli) => {
      const run = (session: string, args: string[]) =>
        cli(args, branchBin, session);
      const ok = (result: SpawnSyncReturns<string>): unknown => {
        expect(result.status, result.stdout + result.stderr).toBe(0);
        return JSON.parse(result.stdout);
      };
      ok(run("orchestrator", ["skills", "sync"]));
      const text = readFileSync(
        join(root, ".agents/skills/forge-build/pull-request.md"),
        "utf8",
      );
      const rule =
        text
          .split("\n")
          .find((line) => line.startsWith("If a worker brief says")) ?? "";
      const created = ok(
        run("orchestrator", [
          "issue",
          "create",
          "--input",
          JSON.stringify({ title: "Worker stop handoff", kind: "task" }),
        ]),
      ) as { result: { id: string } };
      const id = created.result.id;
      const url = "https://example.com/pull/570";
      ok(run("worker", ["issue", "claim", id]));
      // Follow only actions before the documented stop, using its actual CLI examples.
      for (const [action] of rule.matchAll(
        /link an open PR to the issue|release the claim|then stop|stop there/g,
      )) {
        if (action.includes("stop")) break;
        if (action.startsWith("link") && stop === "push") continue;
        const verb = action.startsWith("link") ? "link" : "release";
        const example = new RegExp(
          "`forge issue " + verb + " --input '([^']+)'`",
        ).exec(text);
        expect(example).not.toBeNull();
        ok(
          run("worker", [
            "issue",
            verb,
            "--input",
            example![1]!.replaceAll("<slice>", id).replaceAll("<pr url>", url),
          ]),
        );
      }
      const links = ok(run("orchestrator", ["issue", "links", id])) as {
        result: { records: { value: { url: string } }[] };
      };
      const claimed = run("orchestrator", ["issue", "claim", id]);
      console.log(
        `${stop}: orchestrator links=${links.result.records.length}, claim exit=${claimed.status}`,
      );
      ok(claimed);
      if (stop === "PR open") {
        expect(links.result.records.map((record) => record.value.url)).toEqual([
          url,
        ]);
      } else {
        expect(links.result.records).toEqual([]);
        ok(
          run("orchestrator", [
            "issue",
            "link",
            "--input",
            JSON.stringify({ id, relation: "delivers", url }),
          ]),
        );
      }
      ok(run("orchestrator", ["issue", "release", id]));
    });
  },
  120_000,
);

const adapterDirs = [".claude/skills", ".agents/skills"];
test.each(["lstat", "stat", "cleanup"])(
  "built sync isolates %s access errors",
  (operation) => {
    fixture((root) => {
      const result = spawnSync(
        Bun.which("node")!,
        [
          resolve(import.meta.dirname, "../../node-fixtures/skills/access.mjs"),
          root,
          operation,
        ],
        {
          cwd: root,
          env: { ...process.env, FORGE_DEVICE_ROOT: join(root, "device") },
          encoding: "utf8",
          windowsHide: true,
          timeout: 90_000,
        },
      );
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      for (const code of ["EACCES", "EBUSY", "EPERM"])
        expect(result.stdout).toContain(`${operation} ${code}: reported`);
    });
  },
  120_000,
);

function hashes(root: string) {
  return readdirSync(root, { recursive: true })
    .filter((file) => lstatSync(join(root, String(file))).isFile())
    .map((file) => [
      file,
      createHash("sha256")
        .update(readFileSync(join(root, String(file))))
        .digest("hex"),
    ]);
}

test("built sync manages marked skills and companions in both adapter directories", async () => {
  await withSeededProject(async (root, deviceRoot, baseEnv) => {
    const sync = () => runLocal(root, deviceRoot, ["skills", "sync"], baseEnv);
    const check = () =>
      runLocal(root, deviceRoot, ["skills", "sync", "--check"], baseEnv);
    const first = await sync();
    expect(first.status, first.stdout).toBe(0);
    const original = new Map<string, string>();
    for (const dir of adapterDirs) {
      const skill = join(root, dir, "forge-loop/SKILL.md");
      const text = readFileSync(skill, "utf8");
      expect(text).toContain(`${GENERATED_MARKER}\n`);
      const companions = text
        .split(`${GENERATED_MARKER}\n`)[1]
        ?.match(/^<!-- forge companions: (.+) -->\n/)?.[1]
        ?.split(", ");
      for (const companion of [
        "agents/openai.yaml",
        "dispatch.md",
        "doors.md",
        "memory.md",
        "resume.md",
        "session.md",
        "watching.md",
      ])
        expect(companions).toContain(companion);
      expect(
        readFileSync(join(root, dir, "forge-loop/agents/openai.yaml"), "utf8"),
      ).toBe("policy:\n  allow_implicit_invocation: false\n");
      original.set(skill, text);
      writeFileSync(join(root, dir, "forge-loop/NOTES.md"), "user notes\n");
      writeFileSync(skill, text.replace(/\n/g, "\r\n"));
    }
    const crlf = hashes(root);
    expect((await check()).status).toBe(0);
    expect((await sync()).status).toBe(0);
    expect(hashes(root)).toEqual(crlf);
    const target = join(root, adapterDirs[0]!, "forge-loop/SKILL.md");
    writeFileSync(target, `${original.get(target)}edited\n`);
    const before = hashes(root);
    const drift = await check();
    expect(drift.status).toBe(1);
    expect(drift.stdout).toContain(".claude/skills/forge-loop/SKILL.md");
    expect(drift.stdout).toContain(
      "run forge skills sync; it overwrites edits to generated files",
    );
    expect(hashes(root)).toEqual(before);
    expect((await sync()).status).toBe(0);
    expect(readFileSync(target, "utf8")).toBe(original.get(target)!);
    rmSync(target);
    expect((await sync()).status).toBe(0);
    expect(readFileSync(target, "utf8")).toBe(original.get(target)!);
    for (const dir of adapterDirs) {
      expect(readFileSync(join(root, dir, "forge-loop/NOTES.md"), "utf8")).toBe(
        "user notes\n",
      );
      expect(existsSync(join(root, dir, "forge-loop/agents/openai.yaml"))).toBe(
        true,
      );
    }
    const unmarked = join(root, adapterDirs[0]!, "forge-loop");
    writeFileSync(join(unmarked, "SKILL.md"), "# mine\n");
    writeFileSync(join(unmarked, "agents/openai.yaml"), "mine: true\n");
    expect((await sync()).status).toBe(0);
    expect(readFileSync(join(unmarked, "SKILL.md"), "utf8")).toBe("# mine\n");
    expect(readFileSync(join(unmarked, "agents/openai.yaml"), "utf8")).toBe(
      "mine: true\n",
    );
    const skipped = await check();
    expect(skipped.status).toBe(0);
    expect(skipped.stdout).toContain(
      "left alone because Forge did not write them:",
    );
    const edited = join(root, ".agents/skills/forge-intake/SKILL.md");
    writeFileSync(edited, `${readFileSync(edited, "utf8")}\nedit`);
    const mixed = await check();
    expect(mixed.status).toBe(1);
    expect(mixed.stdout).toContain(".agents/skills/forge-intake/SKILL.md");
    expect(JSON.parse(mixed.stdout)).toMatchObject({
      result: { skipped: [".claude/skills/forge-loop/SKILL.md"] },
      warnings: [{ code: "SKILLS_SKIPPED" }],
    });
    const spawnedCheck = spawnedSync(root, baseEnv, ["--check"]);
    expect(spawnedCheck.status, spawnedCheck.stdout).toBe(1);
    expect(spawnedCheck.stdout).toContain(
      ".agents/skills/forge-intake/SKILL.md",
    );
    expect(JSON.parse(spawnedCheck.stdout)).toMatchObject({
      result: { skipped: [".claude/skills/forge-loop/SKILL.md"] },
      warnings: [{ code: "SKILLS_SKIPPED" }],
    });
    const spawned = spawnedSync(root, baseEnv);
    expect(spawned.status, spawned.stdout).toBe(0);
    expect(readFileSync(edited, "utf8")).not.toContain("\nedit");
    expect(readFileSync(join(unmarked, "SKILL.md"), "utf8")).toBe("# mine\n");
  });
}, 180_000);

test("built sync rejects adapter escapes without mutating the outside directory", async () => {
  await withSeededProject(async (root, deviceRoot, baseEnv) => {
    const local = (args: string[]) => runLocal(root, deviceRoot, args, baseEnv);
    expect((await local(["skills", "sync"])).status).toBe(0);
    const skill = join(root, ".agents/skills/forge-loop/SKILL.md");
    const original = readFileSync(skill, "utf8");
    const outsideSkill = join(root, "outside-skill");
    mkdirSync(outsideSkill);
    writeFileSync(join(outsideSkill, "x"), "untouched\n");
    symlinkSync(
      outsideSkill,
      join(root, ".agents/skills/forge-loop/link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    for (const path of ["../x", "SKILL.md", "agents\\openai.yaml", "link/x"]) {
      const edited = original.replace(
        /^<!-- forge companions: .* -->$/m,
        `<!-- forge companions: ${path} -->`,
      );
      expect(edited).not.toBe(original);
      writeFileSync(skill, edited);
      const before = hashes(root);
      const refused = await local(["skills", "sync"]);
      expect(refused.status, refused.stdout).toBe(6);
      expect(hashes(root)).toEqual(before);
      expect(readFileSync(join(outsideSkill, "x"), "utf8")).toBe("untouched\n");
    }
    writeFileSync(skill, original);
    const path = join(root, ".forge/config.yaml");
    const decoded = yamlConfigCodec.decode(
      readFileSync(path, "utf8"),
      DEFAULT_PARSE_LIMITS,
    );
    if (!decoded.ok) throw new Error(decoded.error.message);
    const config = decoded.value as { blocks: { agent: { config?: object } } };
    const setAdapters = (adapters: object[]) => {
      config.blocks.agent.config = { adapters };
      writeFileSync(path, JSON.stringify(config));
    };
    for (const skills of ["../x", root]) {
      setAdapters([{ id: "bad", detect: [], skills }]);
      const refused = await local(["skills", "sync"]);
      expect(refused.status, refused.stdout).toBe(6);
      expect(refused.stdout).toContain("refusing");
    }
    setAdapters([{ id: "bad", detect: [], surprise: true }]);
    expect((await local(["skills", "sync"])).status).toBe(6);
    const outside = mkdtempSync(join(tmpdir(), "forge-skills-outside-"));
    try {
      writeFileSync(join(outside, "NOTES.md"), "untouched\n");
      symlinkSync(
        outside,
        join(root, "escape"),
        process.platform === "win32" ? "junction" : "dir",
      );
      setAdapters([{ id: "bad", detect: [], skills: "escape/skills" }]);
      expect((await local(["skills", "sync"])).status).toBe(6);
      const spawned = spawnedSync(root, baseEnv);
      expect(spawned.status, spawned.stdout).toBe(6);
      expect(readdirSync(outside)).toEqual(["NOTES.md"]);
      expect(readFileSync(join(outside, "NOTES.md"), "utf8")).toBe(
        "untouched\n",
      );
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
}, 120_000);

const upgradeBin = process.env.FORGE_SKILLS_UPGRADE_BIN;
describe.skipIf(!upgradeBin)("upgrade from main", () => {
  test("built sync retires main's slice skill and keeps user notes", () => {
    fixture((root, cli) => {
      expect(cli(["skills", "sync"], upgradeBin).status).toBe(0);
      for (const dir of adapterDirs) {
        expect(
          readFileSync(join(root, dir, "slice/SKILL.md"), "utf8"),
        ).toContain(GENERATED_MARKER);
        writeFileSync(join(root, dir, "slice/NOTES.md"), "keep me\n");
        expect(
          readFileSync(join(root, dir, "forge-loop/SKILL.md"), "utf8"),
        ).toContain("`slice`");
        writeFileSync(join(root, dir, "forge-loop/NOTES.md"), "loop notes\n");
      }
      expect(cli(["skills", "sync", "--check"]).status).toBe(1);
      expect(cli(["skills", "sync"]).status).toBe(0);
      for (const dir of adapterDirs) {
        expect(existsSync(join(root, dir, "slice/SKILL.md"))).toBe(false);
        expect(
          readFileSync(join(root, dir, "forge-loop/SKILL.md"), "utf8"),
        ).toContain("`forge-cut`");
        expect(
          readFileSync(join(root, dir, "forge-loop/NOTES.md"), "utf8"),
        ).toBe("loop notes\n");
        expect(
          readFileSync(
            join(root, dir, "forge-loop/agents/openai.yaml"),
            "utf8",
          ),
        ).toBe("policy:\n  allow_implicit_invocation: false\n");
        expect(readFileSync(join(root, dir, "slice/NOTES.md"), "utf8")).toBe(
          "keep me\n",
        );
        const cut = readFileSync(join(root, dir, "forge-cut/SKILL.md"), "utf8");
        for (const rule of [
          "400 changed lines",
          "above 800",
          "deletions exceed twice the additions",
          "churn over 518 lines +2",
          "over 10 files +2",
          "`core` or `blocks` +1",
          "light 0-1",
          "standard 2-3",
          "heavy 4-5",
          "forge companions: framing.md",
        ])
          expect(cut).toContain(rule);
        expect(existsSync(join(root, dir, "forge-cut/framing.md"))).toBe(true);
        const intake = readFileSync(
          join(root, dir, "forge-intake/SKILL.md"),
          "utf8",
        );
        expect(intake).toContain("forge-intake");
      }
      expect(cli(["skills", "sync", "--check"]).status).toBe(0);
    }, upgradeBin);
  }, 120_000);
});

test("this repository's copied config syncs the current delivery skills", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-repo-skills-"));
  const repo = resolve(import.meta.dirname, "../../..");
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|HOME|USERPROFILE)$/i.test(
        name,
      ),
    ),
  );
  env.FORGE_DAEMON = "0";
  env.FORGE_DEVICE_ROOT = join(root, "device");
  try {
    mkdirSync(join(root, ".forge"));
    const config = readFileSync(join(repo, ".forge/config.yaml"), "utf8");
    const path = join(root, ".forge/config.yaml");
    writeFileSync(path, config);
    const sync = () =>
      spawnSync(
        Bun.which("node")!,
        [join(repo, "dist/bin/forge.js"), "skills", "sync"],
        {
          cwd: root,
          env,
          encoding: "utf8",
          windowsHide: true,
          timeout: 45_000,
        },
      );
    const synced = sync();
    expect(synced.stdout).toContain('"ok":true');
    expect(synced.status).toBe(0);
    for (const name of ["forge-loop", "forge-intake"])
      expect(existsSync(join(root, ".agents/skills", name, "SKILL.md"))).toBe(
        true,
      );
    writeFileSync(
      path,
      config.replace(
        /^ {2}agent:\r?\n {4}source:\r?\n {6}builtin: forge\/agent\r?\n/m,
        "",
      ),
    );
    const missing = sync();
    expect(missing.status).toBe(1);
    for (const text of [
      "OUTPUT_INVALID",
      "agent.wait",
      "forge/agent",
      ".forge/config.yaml",
      "remove and re-import the template",
    ])
      expect(missing.stdout).toContain(text);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("built delivery import syncs linted router and intake and retires generated loop", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-intake-"));
  const bin = resolve(import.meta.dirname, "../../../dist/bin/forge.js");
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|HOME|USERPROFILE)$/i.test(
        name,
      ),
    ),
  );
  env.FORGE_DAEMON = "0";
  env.FORGE_DEVICE_ROOT = join(root, "device");
  const run = (args: string[]) => {
    const result = spawnSync(Bun.which("node")!, [bin, ...args], {
      cwd: root,
      env,
      encoding: "utf8",
      windowsHide: true,
      timeout: 45_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.stdout).toContain('"ok":true');
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout) as { result: Record<string, unknown> };
  };
  try {
    writeFileSync(
      join(root, "package.json"),
      '{"name":"intake-fixture","scripts":{"test":"node --version"}}',
    );
    writeFileSync(join(root, "package-lock.json"), '{"lockfileVersion":3}');
    mkdirSync(join(root, ".forge"));
    writeFileSync(
      join(root, ".forge/config.yaml"),
      '{"schemaVersion":"forge.config/1","blocks":{}}',
    );
    const revision = run(["config", "show"]).result.revision;
    run([
      "template",
      "import",
      "delivery",
      "--expect-revision",
      String(revision),
    ]);
    const skills = join(root, ".agents/skills");
    mkdirSync(join(skills, "loop"), { recursive: true });
    writeFileSync(
      join(skills, "loop/SKILL.md"),
      `${GENERATED_MARKER}\nold loop`,
    );
    const synced = run(["skills", "sync"]);
    expect(synced.result.removed).toContain(".agents/skills/loop/SKILL.md");
    const names = readdirSync(skills).filter((name) =>
      existsSync(join(skills, name, "SKILL.md")),
    );
    expect(names).toContain("forge-loop");
    expect(names).toContain("forge-intake");
    expect(names).not.toContain("loop");
    const intake = readFileSync(join(skills, "forge-intake/SKILL.md"), "utf8");
    expect(intake).toContain("../forge-loop/dispatch.md");
    expect(intake).toContain("disable-model-invocation: false");
    expect(readFileSync(join(skills, "forge-loop/SKILL.md"), "utf8")).toContain(
      "disable-model-invocation: true",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
