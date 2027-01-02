import { afterAll, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { withoutAgentRunnerVariables } from "../support/agent-runner-env.ts";
import { projectTemp } from "../support/project-temp.ts";
import { classifyChangeManifest } from "../../tools/ci/change-scope.ts";
import { removeFixtureRoot } from "../blocks/report/fixture-cleanup.ts";
import { importHistory } from "../support/git-history.ts";

const workValue = "src/blocks/work/value.ts";
const oldValue = "src/blocks/work/old.ts";
const checkValue = "src/blocks/check/value.ts";
const eventOnlyTarget = "src/blocks/check/value.js";
const memoryValue = "src/blocks/memory/index.ts";
const crossBlock = "test/blocks/memory/cross.integration.test.ts";
const formerReader = "test/blocks/agent/former.test.ts";
const eventReader = "test/blocks/accounts/event-base.test.ts";
const changedTest = "test/blocks/board/direct.test.ts";
const inSource = "src/blocks/memory/local.test.ts";
const nonConsumer = "test/blocks/project/other.test.ts";
const packed = "test/integration/packed.integration.test.ts";
const workTests = [
  "test/blocks/l7-work/coarse.test.ts",
  "test/blocks/work/coarse.test.ts",
];
const checkTest = "test/blocks/l9-check/coarse.test.ts";
const assembly = [
  "test/assembly/shared-store/shared-store.integration.test.ts",
  "test/contract/author.test.ts",
  "test/integration/cli.test.ts",
  "test/surface/cli.test.ts",
  "test/templates/delivery.test.ts",
];
const fallbackTests = [
  ...assembly,
  ...workTests,
  checkTest,
  crossBlock,
  formerReader,
  eventReader,
  changedTest,
  inSource,
  nonConsumer,
].sort();

const configPath = ".forge/config.yaml";
function configured(commands: Record<string, string>) {
  return JSON.stringify({ blocks: { check: { config: { commands } } } });
}
const seedFiles: Record<string, string> = {
  [configPath]: configured({}),
  ...Object.fromEntries(
    [...fallbackTests, packed].map((name) => [name, "export {};"]),
  ),
  [workValue]: "export const value = 1;",
  [checkValue]: "export const value = 1;",
  [eventOnlyTarget]: "export {};",
  [oldValue]: "export {};",
  [memoryValue]: 'export { value } from "../work/value.ts";',
  [formerReader]: 'import "../../../src/blocks/work/old.ts";',
  [nonConsumer]: 'throw new Error("unselected fixture ran");',
  [crossBlock]: [
    'import { expect, test } from "bun:test";',
    'import { value } from "../../../src/blocks/memory/index.ts";',
    'test("memory observes the tested work value", () => expect(value).toBe(2), 1000);',
  ].join("\n"),
};

function treeWith(
  changes: Readonly<Record<string, string>>,
): Record<string, string> {
  return { ...seedFiles, ...changes };
}

function withoutPaths(
  files: Readonly<Record<string, string>>,
  removed: readonly string[],
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(files).filter(([path]) => !removed.includes(path)),
  );
}

const headFiles = treeWith({ [workValue]: "export const value = 2;" });
const baseFiles = treeWith({ "docs/base.md": "export {};" });
const guideFiles = treeWith({ "docs/guide.md": "export {};" });
const docsMergeFiles = treeWith({
  "docs/guide.md": "export {};",
  "docs/base.md": "export {};",
});
const advancedFiles = treeWith({
  "docs/base.md": "export {};",
  "docs/advanced.md": "export {};",
});
const divergedFiles = treeWith({ "docs/advanced.md": "export {};" });
const mergedFiles = treeWith({
  "docs/base.md": "export {};",
  "docs/advanced.md": "export {};",
  [workValue]: "export const value = 2;",
});

let seededRepo: { cwd: string; ancestor: string } | undefined;

afterAll(() => {
  if (seededRepo) removeFixtureRoot(seededRepo.cwd);
});

function baseRepo() {
  if (!seededRepo) seededRepo = seedRepo();
  return seededRepo;
}

async function withRepo(
  run: (repo: ReturnType<typeof fixture>) => Promise<void> | void,
) {
  const base = baseRepo();
  const cwd = mkdtempSync(join(projectTemp(), "forge-ci-selection-"));
  try {
    cpSync(base.cwd, cwd, { recursive: true });
    await run(fixture(cwd, base.ancestor));
  } finally {
    removeFixtureRoot(cwd);
  }
}

function repoTools(cwd: string) {
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    }).trim();
  const write = (path: string, text = "export {};") => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  };
  return { git, write };
}

function seedRepo() {
  const cwd = mkdtempSync(join(projectTemp(), "forge-ci-selection-seed-"));
  const { git, write } = repoTools(cwd);
  git("init", "-qb", "base");
  git("config", "user.name", "Selection Fixture");
  git("config", "user.email", "selection@example.invalid");
  for (const [path, text] of Object.entries(seedFiles)) write(path, text);
  const at = importHistory(
    cwd,
    [
      {
        name: "seed",
        message: "seed selection tree",
        parents: [],
        files: seedFiles,
      },
    ],
    "refs/heads/base",
  );
  git("reset", "-q");
  return { cwd, ancestor: at("seed") };
}

function fixture(cwd: string, ancestor: string) {
  const { git, write } = repoTools(cwd);
  const manifest = (baseSha: string, headSha: string, testedSha = headSha) => {
    const input = {
      event: "pull_request",
      baseSha,
      headSha,
      testedSha,
      commentGuardPaths: [eventOnlyTarget],
      selectAffected: true as const,
    };
    return classifyChangeManifest(input, cwd);
  };
  return { cwd, git, write, ancestor, manifest };
}

function runChanges(
  cwd: string,
  base: string,
  head: string,
  tested: string,
  event = "pull_request",
  guard = eventOnlyTarget,
) {
  return spawnSync(
    process.execPath,
    [join(import.meta.dirname, "../../tools/ci/change-scope.ts")],
    {
      cwd,
      env: {
        PATH: process.env.PATH,
        PATHEXT: process.env.PATHEXT,
        SystemRoot: process.env.SystemRoot,
        EVENT: event,
        BASE_SHA: base,
        HEAD_SHA: head,
        CI_BUILD_SHA: tested,
        COMMENT_GUARD_PATHS: guard,
      },
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
    },
  );
}

const fullDiscovery = {
  scope: "full",
  linuxMode: "all",
  linuxPacked: "all",
  windows: true,
  comment_guard: true,
} as const;

test("an ambiguous merge base falls back to full discovery", async () => {
  await withRepo(async ({ cwd, git, ancestor, manifest }) => {
    const at = importHistory(cwd, [
      {
        name: "head",
        message: "PR source change",
        parents: [ancestor],
        files: headFiles,
      },
      {
        name: "base",
        message: "base change",
        parents: [ancestor],
        files: baseFiles,
      },
      {
        name: "crossBase",
        message: "one merge",
        parents: ["base", "head"],
        files: baseFiles,
      },
      {
        name: "crossHead",
        message: "other merge",
        parents: ["head", "base"],
        files: baseFiles,
      },
      {
        name: "tested",
        message: "tested merge",
        parents: ["crossBase", "crossHead"],
        files: baseFiles,
      },
    ]);
    const head = at("head");
    const base = at("base");
    const crossBase = at("crossBase");
    const crossHead = at("crossHead");
    const tested = at("tested");
    expect(
      git("merge-base", "--all", crossBase, crossHead).split("\n").sort(),
    ).toEqual([base, head].sort());
    git("checkout", "-q", "--detach", tested);

    const result = await manifest(crossBase, crossHead, tested);
    expect(result).toMatchObject({ ...fullDiscovery, testedSha: tested });
    expect(result.tests).toEqual(fallbackTests);
    expect(result.reasons).toContain("ambiguous-merge-base");
  });
}, 10_000);

test("an ambiguous merge base still rejects a tested commit with a different second parent", async () => {
  await withRepo(({ cwd, git, ancestor, manifest }) => {
    const at = importHistory(cwd, [
      {
        name: "head",
        message: "PR source change",
        parents: [ancestor],
        files: headFiles,
      },
      {
        name: "base",
        message: "base change",
        parents: [ancestor],
        files: baseFiles,
      },
      {
        name: "crossBase",
        message: "one merge",
        parents: ["base", "head"],
        files: baseFiles,
      },
      {
        name: "crossHead",
        message: "other merge",
        parents: ["head", "base"],
        files: baseFiles,
      },
      {
        name: "tested",
        message: "unrelated tested merge",
        parents: ["crossBase", "base"],
        files: baseFiles,
      },
    ]);
    const crossBase = at("crossBase");
    const crossHead = at("crossHead");
    const tested = at("tested");
    git("checkout", "-q", "--detach", tested);

    expect(() => manifest(crossBase, crossHead, tested)).toThrow(
      "Tested merge does not match the event base and head",
    );
  });
}, 10_000);

test("a missing merge-group base falls back to full discovery", async () => {
  await withRepo(async ({ cwd, ancestor }) => {
    const baseSha = "1".repeat(40);
    const result = await classifyChangeManifest(
      {
        event: "merge_group",
        baseSha,
        headSha: ancestor,
        testedSha: ancestor,
        commentGuardPaths: [eventOnlyTarget],
        selectAffected: true,
      },
      cwd,
    );
    expect(result).toMatchObject({ ...fullDiscovery, testedSha: ancestor });
    expect(result.tests).toEqual(fallbackTests);
    expect(result.reasons).toContain("merge-group-base-missing");
  });
}, 10_000);

test("the change-scope CLI warns when a missing merge-group base uses full verification", async () => {
  await withRepo(({ cwd, ancestor }) => {
    const baseSha = "1".repeat(40);
    const result = runChanges(cwd, baseSha, ancestor, ancestor, "merge_group");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("scope=full\n");
    expect(result.stdout).toContain("windows=true\n");
    expect(result.stdout).toContain("comment_guard=true\n");
    expect(result.stderr).toContain(
      "::warning::Changes using full verification (merge-group-base-missing)",
    );
  });
}, 10_000);

test("the change-scope precheck classifies a stale PR merge ref", async () => {
  await withRepo(({ cwd, git, ancestor }) => {
    const at = importHistory(cwd, [
      {
        name: "head",
        message: "PR documentation",
        parents: [ancestor],
        files: guideFiles,
      },
      {
        name: "base",
        message: "base change",
        parents: [ancestor],
        files: baseFiles,
      },
      {
        name: "tested",
        message: "merge the PR into the base",
        parents: ["base", "head"],
        files: docsMergeFiles,
      },
      {
        name: "stale",
        message: "stale tested merge",
        parents: ["base", ancestor],
        files: docsMergeFiles,
      },
    ]);
    const head = at("head");
    const base = at("base");
    const tested = at("tested");
    const stale = at("stale");

    const runPrecheck = (testedSha: string) =>
      spawnSync(
        process.execPath,
        [
          join(import.meta.dirname, "../../tools/ci/change-scope.ts"),
          "--precheck",
        ],
        {
          cwd,
          env: {
            PATH: process.env.PATH,
            PATHEXT: process.env.PATHEXT,
            SystemRoot: process.env.SystemRoot,
            EVENT: "pull_request",
            BASE_SHA: base,
            HEAD_SHA: head,
            CI_BUILD_SHA: testedSha,
            COMMENT_GUARD_PATHS: eventOnlyTarget,
          },
          encoding: "utf8",
          timeout: 10_000,
          windowsHide: true,
        },
      );

    git("checkout", "-q", "--detach", stale);
    const rejected = runPrecheck(stale);
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain(
      `::error::Stale PR merge ref: tested merge commit ${stale}`,
    );
    expect(rejected.stderr).toContain(`event base ${base} and head ${head}`);
    expect(rejected.stderr).toContain("exact head");

    git("checkout", "-q", "--detach", tested);
    const accepted = runPrecheck(tested);
    expect(accepted.status, accepted.stderr).toBe(0);
  });
}, 10_000);

const crossHeadChanges = {
  [workValue]: "export const value = 2;",
  [changedTest]: "export const updated = true;",
  [inSource]: "export const updated = true;",
};
const crossReaderChanges = {
  [formerReader]: "export {};",
  [eventReader]: 'import "../../../src/blocks/check/value.js";',
};

test("runs a selected cross-block test and keeps a consumer removed by the tested merge after the base moved", async () => {
  await withRepo(async ({ cwd, git, ancestor, manifest }) => {
    const at = importHistory(cwd, [
      {
        name: "head",
        message: "PR-side work changes",
        parents: [ancestor],
        files: withoutPaths(treeWith(crossHeadChanges), [oldValue]),
      },
      {
        name: "base",
        message: "change readers on the tested base",
        parents: [ancestor],
        files: treeWith(crossReaderChanges),
      },
      {
        name: "tested",
        message: "synthetic merge with check change",
        parents: ["base", "head"],
        files: withoutPaths(
          treeWith({ ...crossHeadChanges, ...crossReaderChanges }),
          [oldValue, eventOnlyTarget],
        ),
      },
    ]);
    const head = at("head");
    const tested = at("tested");
    git("checkout", "-q", "--detach", tested);
    const result = await manifest(ancestor, head, tested);
    expect(result).toMatchObject({
      baseSha: ancestor,
      headSha: head,
      testedSha: tested,
      mergeBaseSha: ancestor,
      scope: "full",
      linuxPacked: "all",
      windows: true,
      comment_guard: true,
    });
    expect(
      result.tests,
      "exact union from both diffs and the removed edge",
    ).toEqual(
      [
        ...assembly,
        ...workTests,
        checkTest,
        crossBlock,
        formerReader,
        eventReader,
        changedTest,
        inSource,
      ].sort(),
    );
    expect(result.linuxMode).toBe("affected");
    const execution = spawnSync(
      process.execPath,
      ["test", ...result.tests.map((file) => "./" + file)],
      {
        cwd,
        encoding: "utf8",
        env: withoutAgentRunnerVariables(),
        timeout: 10_000,
        windowsHide: true,
      },
    );
    expect(execution.status, execution.stderr).toBe(0);
    expect(execution.stderr).toContain("memory observes the tested work value");
    expect(execution.stderr).toContain("1 pass");
  });
}, 30_000);

test("unknown paths, shared build inputs and uncertain resolution keep full source and packed discovery", async () => {
  await withRepo(async ({ cwd, git, ancestor, manifest }) => {
    const variants = [
      ["unknown", "src/blocks/workbench/entry.ts", "export {};"],
      ["shared", "test/node-fixtures/shared.mjs", "export {};"],
      [
        "uncertain",
        workValue,
        "const path = './input.ts'; await import(path);",
      ],
    ] as const;
    const at = importHistory(
      cwd,
      variants.map(([name, path, contents]) => ({
        name,
        message: path,
        parents: [ancestor],
        files: treeWith({ [path]: contents }),
      })),
    );
    for (const [name] of variants) {
      git("checkout", "-q", "--detach", at(name));
      const result = await manifest(ancestor, at(name));
      expect(result).toMatchObject({
        scope: "full",
        linuxMode: "all",
        linuxPacked: "all",
        tests: fallbackTests,
      });
    }
  });
}, 30_000);

test.each([
  "docs/sample/package.json",
  "docs/sample/.npmrc",
  "docs/sample/tsconfig.build.json",
])(
  "a change confined to %s still requires full CI",
  async (path) => {
    await withRepo(async ({ cwd, git, ancestor, manifest }) => {
      const at = importHistory(cwd, [
        {
          name: "tested",
          message: path,
          parents: [ancestor],
          files: treeWith({ [path]: "{}" }),
        },
      ]);
      const tested = at("tested");
      git("checkout", "-q", "--detach", tested);
      expect(await manifest(ancestor, tested)).toMatchObject({
        scope: "full",
        linuxMode: "all",
        linuxPacked: "all",
        tests: fallbackTests,
        windows: true,
        comment_guard: true,
      });
    });
  },
  10_000,
);

test("truthy values from untyped callers cannot opt in to affected selection", async () => {
  await withRepo(async ({ cwd, git, ancestor }) => {
    const at = importHistory(cwd, [
      {
        name: "head",
        message: "change the work block",
        parents: [ancestor],
        files: treeWith({ [workValue]: "export const value = 2;" }),
      },
    ]);
    const head = at("head");
    git("checkout", "-q", "--detach", head);
    for (const selectAffected of ["false", 1, {}]) {
      const result: unknown = await Reflect.apply(
        classifyChangeManifest,
        undefined,
        [
          {
            event: "pull_request",
            baseSha: ancestor,
            headSha: head,
            testedSha: head,
            commentGuardPaths: [eventOnlyTarget],
            selectAffected,
          },
          cwd,
        ],
      );
      expect(result).toMatchObject({ linuxMode: "all", tests: fallbackTests });
    }
  });
}, 10_000);

test("an owned source change narrows with the repository compiler config chain", async () => {
  await withRepo(async ({ cwd, git, ancestor, manifest }) => {
    const compilerChain = {
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          paths: { "fixture/work": ["./src/blocks/work/value.ts"] },
        },
      }),
      "tsconfig.build.json":
        '{"extends":"./tsconfig.json","compilerOptions":{"outDir":"dist","rootDir":"."}}',
      "tsconfig.team.json":
        '{"extends":"./tsconfig.build.json","compilerOptions":{"paths":{}}}',
      "test/blocks/board/tsconfig.json":
        '{"extends":"../../../tsconfig.json","compilerOptions":{"paths":{}}}',
      "test/blocks/agent/tsconfig.json":
        '{"extends":"../../../tsconfig.build.json"}',
      "package.json": JSON.stringify({
        name: "fixture",
        exports: { "./work": "./" + checkValue },
      }),
      [formerReader]: 'import "fixture/work";',
    };
    const at = importHistory(cwd, [
      {
        name: "base",
        message: "seed repository compiler config chain",
        parents: [ancestor],
        files: treeWith(compilerChain),
      },
      {
        name: "head",
        message: "change only the owned work source",
        parents: ["base"],
        files: treeWith({
          ...compilerChain,
          [workValue]: "export const value = 2;",
        }),
      },
    ]);
    const head = at("head");
    git("checkout", "-q", "--detach", head);
    const result = await manifest(at("base"), head);
    expect(result.linuxMode).toBe("affected");
    expect(result.tests).toEqual(
      [...assembly, ...workTests, crossBlock, formerReader].sort(),
    );
  });
}, 10_000);

test("a source change selects consumers when an alternate compiler config clears its alias", async () => {
  await withRepo(async ({ cwd, git, ancestor, manifest }) => {
    const specifier = "src/blocks/work/value.js";
    const aliasChain = {
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: { [specifier]: ["./" + checkValue] },
        },
      }),
      "tsconfig.build.json":
        '{"extends":"./tsconfig.json","compilerOptions":{"paths":{}}}',
      [formerReader]: `import "${specifier}";`,
    };
    const at = importHistory(cwd, [
      {
        name: "base",
        message: "seed alternate compiler alias resolution",
        parents: [ancestor],
        files: treeWith(aliasChain),
      },
      {
        name: "head",
        message: "change the alternate target",
        parents: ["base"],
        files: treeWith({
          ...aliasChain,
          [workValue]: "export const value = 2;",
        }),
      },
    ]);
    const head = at("head");
    git("checkout", "-q", "--detach", head);
    const result = await manifest(at("base"), head);
    expect(
      result.tests,
      "include the alternate compiler config consumer",
    ).toContain(formerReader);
    expect(result.linuxMode).toBe("affected");
  });
}, 10_000);

test.each(["./tsconfig.missing.json", "./tsconfig.json"])(
  "an unchanged compiler config extending %s prevents narrowing",
  async (parent) => {
    await withRepo(async ({ cwd, git, ancestor, manifest }) => {
      const config = { "tsconfig.json": JSON.stringify({ extends: parent }) };
      const at = importHistory(cwd, [
        {
          name: "base",
          message: "seed an unresolvable compiler config",
          parents: [ancestor],
          files: treeWith(config),
        },
        {
          name: "head",
          message: "change an owned work source",
          parents: ["base"],
          files: treeWith({
            ...config,
            [workValue]: "export const value = 2;",
          }),
        },
      ]);
      const head = at("head");
      git("checkout", "-q", "--detach", head);
      const result = await manifest(at("base"), head);
      expect(result).toMatchObject({
        linuxMode: "all",
        linuxPacked: "all",
        tests: fallbackTests,
      });
      expect(result.reasons).toContain("dependency-inventory-uncertain");
    });
  },
  10_000,
);

const script = "templates/delivery/task.mjs";
const childCaller = "test/blocks/accounts/child.test.ts";

test("a changed Node script selects callers of spawnSync, execFile, and fork", async () => {
  await withRepo(async ({ cwd, git, ancestor, manifest }) => {
    const callers = {
      "test/blocks/accounts/spawn.test.ts": [
        'import { spawnSync as run } from "node:child_process";',
        'run("node", ["./templates/delivery/task.mjs", "argument"]);',
      ],
      "test/blocks/agent/exec.test.ts": [
        'import * as child from "child_process";',
        'child.execFile(process.execPath, ["templates/delivery/task.mjs"], () => {});',
      ],
      "test/blocks/report/fork.test.ts": [
        'import { fork } from "node:child_process";',
        'fork("./templates/delivery/task.mjs", { cwd: "." });',
      ],
    };
    const callerFiles = Object.fromEntries(
      Object.entries(callers).map(([path, lines]) => [path, lines.join("\n")]),
    );
    const at = importHistory(cwd, [
      {
        name: "base",
        message: "seed subprocess callers",
        parents: [ancestor],
        files: treeWith({
          ...callerFiles,
          [script]: "export const value = 1;",
        }),
      },
      {
        name: "head",
        message: "change the launched script",
        parents: ["base"],
        files: treeWith({
          ...callerFiles,
          [script]: "export const value = 2;",
        }),
      },
    ]);
    const head = at("head");
    git("checkout", "-q", "--detach", head);
    const result = await manifest(at("base"), head);
    expect(
      result.tests,
      "include the tests that launch the changed script",
    ).toEqual([...assembly, ...Object.keys(callers)].sort());
    expect(result.linuxMode).toBe("affected");
  });
}, 10_000);

test.each([
  'const executable = "node"; run(executable, ["templates/delivery/task.mjs"]);',
  'const entry = "templates/delivery/task.mjs"; run("node", [entry]);',
  'const args = ["templates/delivery/task.mjs"]; run("node", args);',
  'const launch = run; launch("node", ["templates/delivery/task.mjs"]);',
  'run.call(undefined, "node", ["templates/delivery/task.mjs"]);',
  'const launch = run.bind(undefined); launch("node", ["templates/delivery/task.mjs"]);',
  'const dir = "."; run("node", ["templates/delivery/task.mjs"], { cwd: dir });',
  'const options = {}; run("node", ["templates/delivery/task.mjs"], options);',
])(
  "an uncertain subprocess keeps full discovery: %s",
  async (invocation) => {
    await withRepo(async ({ cwd, git, ancestor, manifest }) => {
      const caller =
        'import { spawnSync as run } from "node:child_process";\n' + invocation;
      const at = importHistory(cwd, [
        {
          name: "base",
          message: "seed an uncertain subprocess call",
          parents: [ancestor],
          files: treeWith({
            [childCaller]: caller,
            [script]: "export const value = 1;",
          }),
        },
        {
          name: "head",
          message: "change the launched script",
          parents: ["base"],
          files: treeWith({
            [childCaller]: caller,
            [script]: "export const value = 2;",
          }),
        },
      ]);
      const head = at("head");
      git("checkout", "-q", "--detach", head);
      const result = await manifest(at("base"), head);
      expect(result.linuxMode).toBe("all");
      expect(result.reasons).toContain("dependency-inventory-uncertain");
      expect(result.tests).toContain(childCaller);
    });
  },
  10_000,
);

const childAsset = "templates/delivery/value.json";

test.each(["cat", "./templates/delivery/task.mjs"])(
  "an unmodeled executable %s keeps discovery full when its argument changes",
  async (command) => {
    await withRepo(async ({ cwd, git, ancestor, manifest }) => {
      const caller = [
        'import { spawnSync } from "node:child_process";',
        `spawnSync(${JSON.stringify(command)}, [${JSON.stringify(childAsset)}]);`,
      ].join("\n");
      const at = importHistory(cwd, [
        {
          name: "base",
          message: "seed an unmodeled subprocess and its input",
          parents: [ancestor],
          files: treeWith({
            [childCaller]: caller,
            [script]: "export {};",
            [childAsset]: "1",
          }),
        },
        {
          name: "head",
          message: "change the subprocess input",
          parents: ["base"],
          files: treeWith({
            [childCaller]: caller,
            [script]: "export {};",
            [childAsset]: "2",
          }),
        },
      ]);
      const head = at("head");
      git("checkout", "-q", "--detach", head);
      const result = await manifest(at("base"), head);
      expect(result.linuxMode).toBe("all");
      expect(result.reasons).toContain("dependency-inventory-uncertain");
      expect(result.tests).toContain(childCaller);
    });
  },
  10_000,
);

test("a child working directory with a same-named root file keeps discovery full", async () => {
  await withRepo(async ({ cwd, git, ancestor, manifest }) => {
    const caller = [
      'import { fork } from "node:child_process";',
      'fork("./task.mjs", { cwd: "templates/delivery" });',
    ].join("\n");
    const launched = [
      'import { readFileSync } from "node:fs";',
      'readFileSync("value.json", "utf8");',
    ].join("\n");
    const at = importHistory(cwd, [
      {
        name: "base",
        message: "seed competing root and child inputs",
        parents: [ancestor],
        files: treeWith({
          [childCaller]: caller,
          [script]: launched,
          "value.json": "0",
          [childAsset]: "1",
        }),
      },
      {
        name: "head",
        message: "change only the child input",
        parents: ["base"],
        files: treeWith({
          [childCaller]: caller,
          [script]: launched,
          "value.json": "0",
          [childAsset]: "2",
        }),
      },
    ]);
    const head = at("head");
    git("checkout", "-q", "--detach", head);
    const result = await manifest(at("base"), head);
    expect(result.linuxMode).toBe("all");
    expect(result.reasons).toContain("dependency-inventory-uncertain");
    expect(result.tests).toContain(childCaller);
  });
}, 10_000);

test("Changes requires full CI when the tested merge moves a docs edit into source", async () => {
  await withRepo(async ({ cwd, git, ancestor, manifest }) => {
    const docs = "docs/moved.ts";
    const source = "src/blocks/work/moved.ts";
    const at = importHistory(cwd, [
      {
        name: "docsBefore",
        message: "seed documentation before the rename",
        parents: [ancestor],
        files: treeWith({ [docs]: "export const value = 1;" }),
      },
      {
        name: "head",
        message: "edit documentation on the PR branch",
        parents: ["docsBefore"],
        files: treeWith({ [docs]: "export const value = 2;" }),
      },
      {
        name: "base",
        message: "move the file into source on the event base",
        parents: ["docsBefore"],
        files: treeWith({ [source]: "export const value = 1;" }),
      },
      {
        name: "tested",
        message: "merge the PR into the event base",
        parents: ["base", "head"],
        files: treeWith({ [source]: "export const value = 2;" }),
      },
    ]);
    const docsBefore = at("docsBefore");
    const head = at("head");
    const base = at("base");
    const tested = at("tested");
    expect(git("diff", "--name-only", docsBefore, head)).toBe(docs);
    expect(git("diff", "--name-only", base, tested)).toBe(source);
    expect(git("show", tested + ":" + source)).toBe("export const value = 2;");
    git("checkout", "-q", "--detach", tested);

    const scope = (testedSha: string) =>
      execFileSync(
        process.execPath,
        [join(import.meta.dirname, "../../tools/ci/change-scope.ts")],
        {
          cwd,
          env: {
            PATH: process.env.PATH,
            PATHEXT: process.env.PATHEXT,
            SystemRoot: process.env.SystemRoot,
            EVENT: "pull_request",
            BASE_SHA: base,
            HEAD_SHA: head,
            CI_BUILD_SHA: testedSha,
            COMMENT_GUARD_PATHS: source,
          },
          encoding: "utf8",
          timeout: 10_000,
          windowsHide: true,
        },
      );

    expect((await manifest(base, head, tested)).scope).toBe("full");
    expect(scope(tested)).toContain("scope=full\n");
    expect(scope(tested)).toContain("comment_guard=true");
    expect(scope("")).toContain("scope=full\n");
    expect(scope(head)).toContain("scope=full\n");

    git("checkout", "-q", "--detach", head);
    expect(scope(head)).toContain("scope=docs\n");
  });
}, 30_000);

test.each([
  ["a shared CI input", "package.json", "{}"],
  ["an owned source edit", workValue, "export const value = 2;"],
] as const)(
  "Changes includes %s from the advanced base of a docs-only PR",
  async (_description, path, contents) => {
    await withRepo(async ({ cwd, git, ancestor, manifest }) => {
      const at = importHistory(cwd, [
        {
          name: "head",
          message: "PR documentation",
          parents: [ancestor],
          files: guideFiles,
        },
        {
          name: "advanced",
          message: "change a path only on the tested base",
          parents: [ancestor],
          files: treeWith({ [path]: contents }),
        },
        {
          name: "tested",
          message: "test the PR on the advanced base",
          parents: ["advanced", "head"],
          files: treeWith({ "docs/guide.md": "export {};", [path]: contents }),
        },
      ]);
      const head = at("head");
      const tested = at("tested");
      git("checkout", "-q", "--detach", tested);
      const result = await manifest(ancestor, head, tested);

      expect(result).toMatchObject({
        baseSha: ancestor,
        headSha: head,
        testedSha: tested,
        mergeBaseSha: ancestor,
        scope: "full",
        windows: true,
      });
      if (path === "package.json") {
        expect(result).toMatchObject({
          linuxMode: "all",
          linuxPacked: "all",
          comment_guard: true,
          tests: fallbackTests,
        });
        expect(result.reasons).toContain("unowned-or-shared-change");
      } else {
        for (const expectedTest of [...workTests, crossBlock])
          expect(result.tests).toContain(expectedTest);
      }
    });
  },
  10_000,
);

test.each([
  ["an advanced first parent", "advanced"],
  ["an unrelated first parent", "unrelated"],
  ["a wrong second parent", "wrongHead"],
  ["a shallow ancestry boundary", "shallow"],
  ["a missing event base object", "missing"],
] as const)(
  "the source manifest reader validates a tested merge with %s",
  async (_description, kind) => {
    await withRepo(async ({ cwd, git, write, ancestor, manifest }) => {
      const at = importHistory(cwd, [
        {
          name: "head",
          message: "PR source change",
          parents: [ancestor],
          files: headFiles,
        },
        {
          name: "eventBase",
          message: "event base",
          parents: [ancestor],
          files: baseFiles,
        },
        {
          name: "testedBase",
          message: "advanced base",
          parents: ["eventBase"],
          files: advancedFiles,
        },
        {
          name: "tested",
          message: "tested PR",
          parents: ["testedBase", "head"],
          files: mergedFiles,
        },
        ...(kind === "unrelated"
          ? [
              {
                name: "root",
                message: "unrelated root",
                parents: [],
                files: mergedFiles,
              },
              {
                name: "invalid",
                message: "invalid merge",
                parents: ["root", "head"],
                files: mergedFiles,
              },
            ]
          : []),
        ...(kind === "wrongHead"
          ? [
              {
                name: "invalid",
                message: "invalid merge",
                parents: ["testedBase", "eventBase"],
                files: mergedFiles,
              },
            ]
          : []),
      ]);
      const eventBase = at("eventBase");
      const head = at("head");
      const testedBase = at("testedBase");
      const tested = at("tested");
      git("checkout", "-q", "--detach", tested);
      const { digest: _digest, ...payload } = await manifest(
        eventBase,
        head,
        tested,
      );
      expect(payload).toMatchObject({
        baseSha: eventBase,
        headSha: head,
        testedSha: tested,
        scope: "full",
        linuxMode: "affected",
      });
      if (kind === "unrelated" || kind === "wrongHead") {
        payload.testedSha = at("invalid");
        git("checkout", "-q", "--detach", payload.testedSha);
      }
      if (kind === "shallow") write(".git/shallow", testedBase + "\n");
      if (kind === "missing") payload.baseSha = "a".repeat(40);
      const digest = createHash("sha256")
        .update(JSON.stringify(payload))
        .digest("hex");
      write("source-manifest.json", JSON.stringify({ ...payload, digest }));
      write("test/timings.json", '{"files":{}}');
      write(
        "package.json",
        JSON.stringify({
          scripts: {
            "test:unit":
              "bun test --path-ignore-patterns '**/*.integration.test.ts'",
            "test:integration": "bun test .integration.test",
          },
        }),
      );
      const result = spawnSync(
        process.execPath,
        [
          join(import.meta.dirname, "../../tools/ci/test-shards.ts"),
          "test:integration",
          "1/1",
          "--manifest",
          "source-manifest.json",
          "--list",
        ],
        { cwd, encoding: "utf8", timeout: 10_000, windowsHide: true },
      );
      if (kind === "advanced") {
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain(JSON.stringify(crossBlock));
      } else {
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          "Source manifest base and head do not match the tested merge",
        );
      }
    });
  },
  15_000,
);

test.each([
  ["a first parent outside the event base ancestry", "diverged"],
  ["a different second parent", "wrongHead"],
  ["a single parent", "single"],
  ["three parents", "octopus"],
  ["a shallow ancestry boundary", "shallow"],
] as const)(
  "Changes rejects a tested commit with %s",
  async (_description, kind) => {
    await withRepo(({ cwd, git, write, ancestor, manifest }) => {
      const testedFiles = kind === "diverged" ? divergedFiles : advancedFiles;
      const at = importHistory(cwd, [
        {
          name: "head",
          message: "PR documentation",
          parents: [ancestor],
          files: guideFiles,
        },
        {
          name: "eventBase",
          message: "event base",
          parents: [ancestor],
          files: baseFiles,
        },
        {
          name: "testedBase",
          message: "tested base",
          parents: [kind === "diverged" ? ancestor : "eventBase"],
          files: testedFiles,
        },
        {
          name: "tested",
          message: "tested commit",
          parents:
            kind === "single"
              ? ["testedBase"]
              : kind === "wrongHead"
                ? ["testedBase", ancestor]
                : kind === "octopus"
                  ? ["testedBase", "head", ancestor]
                  : ["testedBase", "head"],
          files: testedFiles,
        },
      ]);
      const eventBase = at("eventBase");
      const head = at("head");
      const testedBase = at("testedBase");
      const tested = at("tested");
      git("checkout", "-q", "--detach", tested);
      if (kind === "shallow") write(".git/shallow", testedBase + "\n");

      expect(() => manifest(eventBase, head, tested)).toThrow(
        kind === "shallow"
          ? "Changes requires complete Git history"
          : "Tested merge does not match the event base and head",
      );
    });
  },
  10_000,
);

for (const trigger of ["import", "normal member"] as const)
  test(`packed groups stay whole through ${trigger}`, async () => {
    await withRepo(async ({ cwd, git, ancestor, manifest }) => {
      const other = "test/other/packed.integration.test.ts";
      const files = treeWith({
        [configPath]: configured({
          "first-regression": `bun test ${changedTest} ${packed}`,
          "second-regression": `bun test ${other} ${nonConsumer}`,
        }),
        [packed]: 'import "../../src/blocks/work/value.ts";',
        [other]: "export {};",
      });
      const source = trigger === "import" ? workValue : changedTest;
      const at = importHistory(cwd, [
        { name: "base", message: "groups", parents: [ancestor], files },
        {
          name: "edit",
          message: "edit",
          parents: ["base"],
          files: { ...files, [source]: "export const value = 2;" },
        },
      ]);
      git("checkout", "-q", "--detach", at("edit"));
      const result = await manifest(at("base"), at("edit"));
      expect(result.linuxMode).toBe("affected");
      expect(result.linuxPacked).toBe("all");
      expect(result.tests).toContain(changedTest);
      expect(result.tests).toContain(nonConsumer);
      expect(result.tests).not.toContain(packed);
      expect(result.tests).not.toContain(other);
    });
  }, 30000);

test("affected regression membership comes from the tested commit and includes packed tests", async () => {
  await withRepo(async ({ cwd, git, write, ancestor, manifest }) => {
    const config = configured({
      "work-regression": `bun test ${workTests[0]} ${nonConsumer} ${packed}`,
    });
    const at = importHistory(cwd, [
      {
        name: "configured",
        message: "define group",
        parents: [ancestor],
        files: treeWith({ [configPath]: config }),
      },
      {
        name: "edit",
        message: "change work",
        parents: ["configured"],
        files: { ...headFiles, [configPath]: config },
      },
    ]);
    git("checkout", "-q", "--detach", at("edit"));
    write(configPath, configured({}));
    const result = await manifest(at("configured"), at("edit"));
    expect(result.linuxMode).toBe("affected");
    expect(result.tests).toContain(nonConsumer);
    expect(result.tests).not.toContain(packed);
    expect(result.linuxPacked).toBe("all");
  });
}, 30000);

for (const command of ["npm test", "bun test test/missing.test.ts"])
  test(`full fallback rejects invalid regression ${command}`, async () => {
    await withRepo(({ cwd, git, ancestor, manifest }) => {
      const at = importHistory(cwd, [
        {
          name: "broken",
          message: "change config",
          parents: [ancestor],
          files: treeWith({
            [configPath]: configured({ "broken-regression": command }),
          }),
        },
      ]);
      git("checkout", "-q", "--detach", at("broken"));
      expect(() => manifest(ancestor, at("broken"))).toThrow(
        "broken-regression",
      );
    });
  }, 30000);
for (const [job, member] of [
  ["packed", packed],
  ["team", "test/team/group.test.ts"],
  ["cloud", "test/cloud/group.test.ts"],
] as const)
  test(`regression enables ${job} in changes output`, async () => {
    await withRepo(async ({ cwd, git, ancestor, manifest }) => {
      const source = "test/assembly/board/direct.test.ts";
      const files = treeWith({
        [configPath]: configured({
          "board-regression": `bun test ${source} ${member}`,
        }),
        [member]: "export {};",
        [source]: "export {};",
      });
      const at = importHistory(cwd, [
        { name: "base", message: "group", parents: [ancestor], files },
        {
          name: "edit",
          message: "edit",
          parents: ["base"],
          files: { ...files, [source]: "export const value = 2;" },
        },
      ]);
      git("checkout", "-q", "--detach", at("edit"));
      const result = await manifest(at("base"), at("edit"));
      expect(result.linuxMode).toBe("affected");
      if (job === "packed") expect(result.linuxPacked).toBe("all");
      else expect(result.tests).toContain(member);
      const output = runChanges(cwd, at("base"), at("edit"), at("edit"));
      expect(output.status).toBe(0);
      expect(output.stdout).toContain(`${job}=true`);
    });
  }, 30000);

test("ready dev manifest names unrelated slow omissions and retains area and unmeasured tests", async () => {
  await withRepo(async ({ cwd, git, write, ancestor }) => {
    const unrelated = assembly[0]!;
    const related = workTests[0]!;
    write(
      "test/timings.json",
      JSON.stringify({ files: { [unrelated]: 10, [related]: 9 } }),
    );
    git("add", "test/timings.json");
    git("commit", "-qm", "record timings");
    const baseSha = git("rev-parse", "HEAD");
    write(workValue, "export const value=2;");
    git("commit", "-qam", "change work");
    const testedSha = git("rev-parse", "HEAD");
    const input = {
      event: "pull_request",
      baseSha,
      headSha: testedSha,
      testedSha,
      commentGuardPaths: [eventOnlyTarget],
      selectAffected: true as const,
    };
    const dev = {
      base: "dev",
      draft: false,
      windows: false,
      cloud: "true",
      team: "true",
    };
    const before = await classifyChangeManifest(input, cwd);
    const after = await classifyChangeManifest({ ...input, dev }, cwd);
    expect(before.tests).toContain(unrelated);
    expect(after.tests).toEqual(
      before.tests.filter((file) => file !== unrelated),
    );
    expect(after.tests).toContain(related);
    expect(after.tests).toContain(workTests[1]!);
    expect(after.reasons).toContain(
      "slow-unrelated 1 (no changed test, import or area): " + unrelated,
    );
    const shared = await classifyChangeManifest(
      { ...input, baseSha: ancestor, dev },
      cwd,
    );
    expect(shared.tests).toContain(unrelated);
  });
}, 30_000);
