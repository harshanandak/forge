import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { parse } from "yaml";
import { gitExecutable } from "../../tools/git-executable.ts";

type Step = {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  "working-directory"?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
};

type Job = {
  "runs-on"?: string;
  env?: Record<string, string>;
  steps: Step[];
};

type Workflow = {
  name?: string;
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean };
  jobs: Record<string, Job>;
};

const repoRoot = resolve(import.meta.dirname, "../..");
const workflowPath = new URL(
  "../../.github/workflows/windows-tests.yml",
  import.meta.url,
);
const ciPath = new URL("../../.github/workflows/ci.yml", import.meta.url);
const raw = readFileSync(workflowPath, "utf8");
const workflow = parse(raw) as Workflow;
const ci = parse(readFileSync(ciPath, "utf8"), { maxAliasCount: 200 }) as {
  jobs: Record<string, { steps?: Step[] }>;
};

function pinnedActionShas(doc: { jobs: Record<string, { steps?: Step[] }> }) {
  const map = new Map<string, Set<string>>();
  for (const job of Object.values(doc.jobs)) {
    for (const step of job.steps ?? []) {
      if (!step.uses || step.uses.startsWith("./")) continue;
      const [action = "", ref = ""] = step.uses.split("@");
      const refs = map.get(action) ?? new Set<string>();
      refs.add(ref);
      map.set(action, refs);
    }
  }
  return map;
}

function runValidator(
  cwd: string,
  env: {
    TEST_PATHS: string;
    NODE_VERSION?: string;
    RUN_BUILD?: string;
    GITHUB_OUTPUT?: string;
  },
) {
  const job = workflow.jobs["windows-tests"]!;
  const step = job.steps.find((item) => item.id === "validate")!;
  return spawnSync(
    "bash",
    ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run!],
    {
      cwd,
      env: {
        PATH: process.env.PATH,
        TEST_PATHS: env.TEST_PATHS,
        NODE_VERSION: env.NODE_VERSION ?? "24",
        RUN_BUILD: env.RUN_BUILD ?? "true",
        ...(env.GITHUB_OUTPUT ? { GITHUB_OUTPUT: env.GITHUB_OUTPUT } : {}),
      },
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
    },
  );
}

test("windows-tests workflow is dispatch-only with minimal permissions and concurrency", () => {
  expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
  const dispatch = workflow.on.workflow_dispatch as {
    inputs: Record<
      string,
      {
        type: string;
        required?: boolean;
        default?: unknown;
        options?: string[];
      }
    >;
  };
  expect(dispatch.inputs.test_paths?.type).toBe("string");
  expect(dispatch.inputs.test_paths?.required).toBe(true);
  expect(dispatch.inputs.node_version?.type).toBe("choice");
  expect(dispatch.inputs.node_version?.options).toEqual(["24", "26"]);
  expect(dispatch.inputs.node_version?.default).toBe("24");
  expect(dispatch.inputs.build?.type).toBe("boolean");
  expect(dispatch.inputs.build?.default).toBe(true);
  expect(workflow.permissions).toEqual({ contents: "read" });
  expect(workflow.concurrency?.group).toContain("github.workflow");
  expect(workflow.concurrency?.group).toContain("github.ref");
  expect(workflow.concurrency?.["cancel-in-progress"]).toBe(true);
  expect(workflow.jobs["windows-tests"]?.["runs-on"]).toBe("windows-latest");
}, 30_000);

test("windows-tests pins every external action to a 40-char SHA matching ci.yml", () => {
  const ciPins = pinnedActionShas(ci);
  const job = workflow.jobs["windows-tests"]!;
  for (const step of job.steps) {
    if (!step.uses || step.uses.startsWith("./")) continue;
    const match = /^([^@\s]+)@([a-f0-9]{40})$/.exec(step.uses);
    expect(match, step.uses).not.toBeNull();
    const action = match![1]!;
    const sha = match![2]!;
    expect(ciPins.get(action)?.has(sha), `${action}@${sha}`).toBe(true);
  }
}, 30_000);

test("windows-tests never interpolates inputs directly inside run scripts", () => {
  const job = workflow.jobs["windows-tests"]!;
  for (const step of job.steps) {
    if (!step.run) continue;
    expect(step.run).not.toMatch(/\$\{\{\s*(?:github\.event\.)?inputs\./);
  }
}, 30_000);

test("windows-tests validator accepts tracked test paths and rejects unsafe input", () => {
  const dir = mkdtempSync(join(tmpdir(), "forge-win-dispatch-"));
  const git = (...args: string[]) =>
    execFileSync(gitExecutable(), args, { cwd: dir, encoding: "utf8" });
  try {
    git("init", "-q");
    mkdirSync(join(dir, "test/unit"), { recursive: true });
    mkdirSync(join(dir, "test/cloud"), { recursive: true });
    writeFileSync(join(dir, "test/unit/alpha.test.ts"), "");
    writeFileSync(join(dir, "test/unit/beta-1.test.ts"), "");
    writeFileSync(join(dir, "test/unit/packed.integration.test.ts"), "");
    writeFileSync(
      join(dir, "test/unit/consumer-suite.test.ts"),
      "process.env.FORGE_PACKED_CONSUMER\n",
    );
    writeFileSync(
      join(dir, "test/unit/string-mention.test.ts"),
      'const label = "FORGE_PACKED_CONSUMER";\n',
    );
    writeFileSync(join(dir, "test/cloud/worker.test.ts"), "");
    writeFileSync(join(dir, "test/not-a-test.ts"), "");
    git("add", ".");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-qm",
      "seed",
    );

    const ok = runValidator(dir, {
      TEST_PATHS:
        "test/unit/alpha.test.ts test/unit/beta-1.test.ts test/unit/string-mention.test.ts",
    });
    expect(ok.status, ok.stdout + ok.stderr).toBe(0);

    const rejected: [string, string][] = [
      ["empty", ""],
      ["whitespace only", "   "],
      ["parent traversal", "test/../secret.test.ts"],
      ["leading slash", "/test/unit/alpha.test.ts"],
      ["semicolon", "test/unit/alpha.test.ts;echo hi"],
      ["command substitution", "$(whoami)"],
      ["backticks", "`whoami`"],
      ["pipe", "test/unit/alpha.test.ts|cat"],
      ["ampersand", "test/unit/alpha.test.ts&&dir"],
      ["newline", "test/unit/alpha.test.ts\ntest/unit/beta-1.test.ts"],
      ["wrong directory", "src/index.test.ts"],
      ["wrong extension", "test/not-a-test.ts"],
      ["untracked file", "test/unit/missing.test.ts"],
      ["double slash", "test//unit/alpha.test.ts"],
      ["packed journey", "test/unit/packed.integration.test.ts"],
      ["packed consumer suite", "test/unit/consumer-suite.test.ts"],
      [
        "mixed list with packed journey",
        "test/unit/alpha.test.ts test/unit/packed.integration.test.ts",
      ],
    ];
    for (const [label, value] of rejected) {
      const result = runValidator(dir, { TEST_PATHS: value });
      expect(result.status, label).not.toBe(0);
    }

    const packedOutput = runValidator(dir, {
      TEST_PATHS: "test/unit/packed.integration.test.ts",
    });
    expect(packedOutput.stdout).toContain("Packed journey");

    const nonCloudOutputFile = join(dir, "non-cloud.out");
    const nonCloud = runValidator(dir, {
      TEST_PATHS: "test/unit/alpha.test.ts",
      GITHUB_OUTPUT: nonCloudOutputFile,
    });
    expect(nonCloud.status, nonCloud.stdout + nonCloud.stderr).toBe(0);
    expect(readFileSync(nonCloudOutputFile, "utf8")).toContain(
      "needs_cloud=false",
    );

    const cloudOutputFile = join(dir, "cloud.out");
    const cloud = runValidator(dir, {
      TEST_PATHS: "test/unit/alpha.test.ts test/cloud/worker.test.ts",
      GITHUB_OUTPUT: cloudOutputFile,
    });
    expect(cloud.status, cloud.stdout + cloud.stderr).toBe(0);
    expect(readFileSync(cloudOutputFile, "utf8")).toContain("needs_cloud=true");

    const cloudStep = workflow.jobs["windows-tests"]!.steps.find(
      (step) => step["working-directory"] === "cloud",
    );
    expect(cloudStep?.if).toBe("steps.validate.outputs.needs_cloud == 'true'");
    expect(cloudStep?.run).toBe(
      "bun install --frozen-lockfile --ignore-scripts",
    );

    expect(
      runValidator(dir, {
        TEST_PATHS: "test/unit/alpha.test.ts",
        NODE_VERSION: "25",
      }).status,
    ).not.toBe(0);
    expect(
      runValidator(dir, {
        TEST_PATHS: "test/unit/alpha.test.ts",
        RUN_BUILD: "maybe",
      }).status,
    ).not.toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

function discoverPackedTests(): string[] {
  const tracked = execFileSync(gitExecutable(), ["ls-files", "-z", "test/"], {
    cwd: repoRoot,
    encoding: "utf8",
  })
    .split("\0")
    .filter((file) => /\.(?:ts|tsx|js|mjs|cjs)$/.test(file));
  const files = new Set(tracked);
  const direct = new Set<string>();
  const imports = new Map<string, { target: string; clause: string }[]>();
  const importRe =
    /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  const envRe =
    /(?:^|[^"'`\w])process\.env(?:\.FORGE_PACKED_CONSUMER\b|\[["']FORGE_PACKED_CONSUMER["']\])/m;

  const resolveRelative = (from: string, spec: string): string | null => {
    if (!spec.startsWith(".")) return null;
    const base = posix.normalize(posix.join(dirname(from), spec));
    for (const candidate of [
      base,
      `${base}.ts`,
      `${base}.js`,
      `${base}.mjs`,
      `${base}/index.ts`,
    ]) {
      if (files.has(candidate)) return candidate;
    }
    return null;
  };

  for (const file of tracked) {
    const source = readFileSync(join(repoRoot, file), "utf8");
    if (envRe.test(source)) direct.add(file);
    const deps: { target: string; clause: string }[] = [];
    for (const match of source.matchAll(importRe)) {
      const target = resolveRelative(file, match[1]!);
      if (target) deps.push({ target, clause: match[0] });
    }
    imports.set(file, deps);
  }

  const packed = new Set(direct);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [file, deps] of imports) {
      if (packed.has(file)) continue;
      for (const dep of deps) {
        if (!packed.has(dep.target)) continue;
        if (
          dep.target === "test/integration/packed-consumer.ts" &&
          !/\bpackedConsumer\b/.test(dep.clause)
        ) {
          continue;
        }
        packed.add(file);
        changed = true;
        break;
      }
    }
  }

  return [...packed].filter((file) => file.endsWith(".test.ts")).sort();
}

test("windows-tests validator accepts its own structure test and rejects every repository packed test", () => {
  const selfPath = "test/structure/windows-tests-workflow.integration.test.ts";
  const selfResult = runValidator(repoRoot, { TEST_PATHS: selfPath });
  expect(selfResult.status, selfResult.stdout + selfResult.stderr).toBe(0);

  const packedTests = discoverPackedTests();
  expect(packedTests.length).toBeGreaterThan(0);
  expect(packedTests).toContain(
    "test/assembly/session-identity/packed.integration.test.ts",
  );
  expect(packedTests).toContain(
    "test/blocks/report/debug-packed.integration.test.ts",
  );
  expect(packedTests).toContain(
    "test/blocks/report/sender/packed.integration.test.ts",
  );

  for (const packedTest of packedTests) {
    const result = runValidator(repoRoot, { TEST_PATHS: packedTest });
    expect(result.status, packedTest).not.toBe(0);
    expect(result.stdout, packedTest).toContain("Packed journey");
  }

  const mixed = runValidator(repoRoot, {
    TEST_PATHS: `${selfPath} ${packedTests[0]!}`,
  });
  expect(mixed.status, mixed.stdout + mixed.stderr).not.toBe(0);
  expect(mixed.stdout).toContain("Packed journey");
}, 60_000);
