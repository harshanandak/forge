import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { classifyChangeManifest } from "../../tools/ci/change-scope.ts";

const workValue = "src/blocks/work/value.ts";
const oldValue = "src/blocks/work/old.ts";
const checkValue = "src/blocks/check/value.ts";
const eventOnlyTarget = "src/blocks/check/value.js";
const memoryValue = "src/blocks/memory/index.ts";
const crossBlock = "test/blocks/memory/cross.integration.test.ts";
const formerReader = "test/blocks/agent/former.test.ts";
const eventReader = "test/blocks/accounts/event-base.test.ts";
const changedTest = "hub/test/direct.test.ts";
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

async function withRepo(
  run: (repo: ReturnType<typeof fixture>) => Promise<void>,
) {
  const cwd = mkdtempSync(join(tmpdir(), "forge-ci-selection-"));
  try {
    await run(fixture(cwd));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function fixture(cwd: string) {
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
  const commit = (label: string) => {
    git("add", "-A");
    git("commit", "-qm", label);
    return git("rev-parse", "HEAD");
  };
  git("init", "-qb", "base");
  git("config", "user.name", "Selection Fixture");
  git("config", "user.email", "selection@example.invalid");
  for (const name of [...fallbackTests, packed]) write(name);
  write(workValue, "export const value = 1;");
  write(checkValue, "export const value = 1;");
  write(eventOnlyTarget);
  write(oldValue, "export {};");
  write(memoryValue, 'export { value } from "../work/value.ts";');
  write(formerReader, 'import "../../../src/blocks/work/old.ts";');
  write(nonConsumer, 'throw new Error("unselected fixture ran");');
  write(
    crossBlock,
    [
      'import { expect, test } from "bun:test";',
      'import { value } from "../../../src/blocks/memory/index.ts";',
      'test("memory observes the tested work value", () => expect(value).toBe(2), 1000);',
    ].join("\n"),
  );
  const ancestor = commit("seed selection tree");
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
  return { cwd, git, write, commit, ancestor, manifest };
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
  windows_acl: true,
  comment_guard: true,
};
const fullChangesOutput =
  "scope=full\nwindows=true\nwindows_acl=true\ncomment_guard=true\n";

test.each(["older", "newer"] as const)(
  "a %s event base gives full discovery on the verified merge",
  async (eventAge) => {
    await withRepo(async ({ cwd, git, write, commit, manifest }) => {
      git("checkout", "-qb", "actor");
      write("docs/edited.md");
      const head = commit("PR documentation edit");
      git("checkout", "-q", "base");
      const baseOnlyTest = "test/blocks/accounts/base-only.test.ts";
      write(baseOnlyTest);
      const older = commit("base with a new test");
      write("docs/base.md");
      const newer = commit("newer base");
      const [eventBase, testedBase] =
        eventAge === "older" ? [older, newer] : [newer, older];
      git("checkout", "-q", "--detach", testedBase);
      git("merge", "-q", "--no-ff", "-m", "merge the PR", head);
      const tested = git("rev-parse", "HEAD");
      expect(git("show", "-s", "--format=%P", tested)).toBe(
        `${testedBase} ${head}`,
      );

      const cli = runChanges(cwd, eventBase, head, tested);
      expect(cli.status).toBe(0);
      expect(cli.stdout).toBe(fullChangesOutput);
      const result = await manifest(eventBase, head, tested);
      expect(result).toMatchObject({
        ...fullDiscovery,
        testedSha: tested,
        tests: [...fallbackTests, baseOnlyTest].sort(),
      });
      expect(result.reasons).toContain("event-base-mismatch");
      expect(cli.stderr).toContain("event-base-mismatch");
      expect(() => manifest(eventBase, testedBase, tested)).toThrow();
      expect(runChanges(cwd, eventBase, testedBase, tested).status).toBe(1);
    });
  },
  10_000,
);

test("merge group warns when a missing base forces full discovery", async () => {
  await withRepo(async ({ cwd, ancestor }) => {
    const baseSha = "1".repeat(40);
    const result = runChanges(cwd, baseSha, ancestor, ancestor, "merge_group");
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(fullChangesOutput);
    expect(result.stderr).toContain("::warning::");
    expect(result.stderr).toContain("merge-group-base-missing");
    expect(
      await classifyChangeManifest(
        {
          event: "merge_group",
          baseSha,
          headSha: ancestor,
          testedSha: ancestor,
          commentGuardPaths: [eventOnlyTarget],
          selectAffected: true,
        },
        cwd,
      ),
    ).toMatchObject({
      ...fullDiscovery,
      testedSha: ancestor,
      tests: fallbackTests,
    });
  });
}, 10_000);

test("runs a selected cross-block test and keeps a base-only consumer in the synthetic merge union", async () => {
  await withRepo(async ({ cwd, git, write, commit, ancestor, manifest }) => {
    git("checkout", "-qb", "head");
    write(workValue, "export const value = 2;");
    write(changedTest, "export const updated = true;");
    write(inSource, "export const updated = true;");
    git("rm", "-q", oldValue);
    const head = commit("PR-side work changes");

    git("checkout", "-q", "base");
    write(formerReader);
    write(eventReader, 'import "../../../src/blocks/check/value.js";');
    const base = commit("change readers on the event base");
    git("merge", "-q", "--no-ff", "--no-commit", head);
    git("rm", "-q", eventOnlyTarget);
    const tested = commit("synthetic merge with check change");
    const result = await manifest(base, head, tested);
    expect(result).toMatchObject({
      baseSha: base,
      headSha: head,
      testedSha: tested,
      mergeBaseSha: ancestor,
      scope: "full",
      linuxPacked: "all",
      windows: true,
      windows_acl: false,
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
      { cwd, encoding: "utf8", timeout: 10_000, windowsHide: true },
    );
    expect(execution.status, execution.stderr).toBe(0);
    expect(execution.stderr).toContain("memory observes the tested work value");
    expect(execution.stderr).toContain("1 pass");
  });
}, 30_000);

test("unknown paths, shared build inputs and uncertain resolution keep full source and packed discovery", async () => {
  await withRepo(async ({ write, commit, ancestor, manifest, git }) => {
    for (const [file, contents] of [
      ["src/blocks/workbench/entry.ts", "export {};"],
      ["test/node-fixtures/shared.mjs", "export {};"],
      [workValue, "const path = './input.ts'; await import(path);"],
    ] as const) {
      git("checkout", "-q", "--detach", ancestor);
      write(file, contents);
      const tested = commit(file);
      const result = await manifest(ancestor, tested);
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
    await withRepo(async ({ write, commit, ancestor, manifest }) => {
      write(path, "{}");
      expect(await manifest(ancestor, commit(path))).toMatchObject({
        scope: "full",
        linuxMode: "all",
        linuxPacked: "all",
        tests: fallbackTests,
        windows: true,
        windows_acl: true,
        comment_guard: true,
      });
    });
  },
  10_000,
);

test("truthy values from untyped callers cannot opt in to affected selection", async () => {
  await withRepo(async ({ cwd, write, commit, ancestor }) => {
    write(workValue, "export const value = 2;");
    const head = commit("change the work block");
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
  await withRepo(async ({ write, commit, manifest }) => {
    write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          paths: { "fixture/work": ["./src/blocks/work/value.ts"] },
        },
      }),
    );
    write(
      "tsconfig.build.json",
      '{"extends":"./tsconfig.json","compilerOptions":{"outDir":"dist","rootDir":"."}}',
    );
    write(
      "tsconfig.team.json",
      '{"extends":"./tsconfig.build.json","compilerOptions":{"paths":{}}}',
    );
    write(
      "hub/tsconfig.json",
      '{"extends":"../tsconfig.json","compilerOptions":{"paths":{}}}',
    );
    write(
      "test/blocks/agent/tsconfig.json",
      '{"extends":"../../../tsconfig.build.json"}',
    );
    write(
      "package.json",
      JSON.stringify({
        name: "fixture",
        exports: { "./work": "./" + checkValue },
      }),
    );
    write(formerReader, 'import "fixture/work";');
    const base = commit("seed repository compiler config chain");
    write(workValue, "export const value = 2;");
    const result = await manifest(
      base,
      commit("change only the owned work source"),
    );
    expect(result.linuxMode).toBe("affected");
    expect(result.tests).toEqual(
      [...assembly, ...workTests, crossBlock, formerReader].sort(),
    );
  });
}, 10_000);

test("a source change selects consumers when an alternate compiler config clears its alias", async () => {
  await withRepo(async ({ write, commit, manifest }) => {
    const specifier = "src/blocks/work/value.js";
    write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: { [specifier]: ["./" + checkValue] },
        },
      }),
    );
    write(
      "tsconfig.build.json",
      '{"extends":"./tsconfig.json","compilerOptions":{"paths":{}}}',
    );
    write(formerReader, `import "${specifier}";`);
    const base = commit("seed alternate compiler alias resolution");
    write(workValue, "export const value = 2;");
    const result = await manifest(base, commit("change the alternate target"));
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
    await withRepo(async ({ write, commit, manifest }) => {
      write("tsconfig.json", JSON.stringify({ extends: parent }));
      const base = commit("seed an unresolvable compiler config");
      write(workValue, "export const value = 2;");
      const result = await manifest(
        base,
        commit("change an owned work source"),
      );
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
  await withRepo(async ({ write, commit, manifest }) => {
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
    for (const [path, lines] of Object.entries(callers))
      write(path, lines.join("\n"));
    write(script, "export const value = 1;");
    const base = commit("seed subprocess callers");
    write(script, "export const value = 2;");
    const result = await manifest(base, commit("change the launched script"));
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
    await withRepo(async ({ write, commit, manifest }) => {
      write(
        childCaller,
        'import { spawnSync as run } from "node:child_process";\n' + invocation,
      );
      write(script, "export const value = 1;");
      const base = commit("seed an uncertain subprocess call");
      write(script, "export const value = 2;");
      const result = await manifest(base, commit("change the launched script"));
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
    await withRepo(async ({ write, commit, manifest }) => {
      write(
        childCaller,
        [
          'import { spawnSync } from "node:child_process";',
          `spawnSync(${JSON.stringify(command)}, [${JSON.stringify(childAsset)}]);`,
        ].join("\n"),
      );
      write(script, "export {};");
      write(childAsset, "1");
      const base = commit("seed an unmodeled subprocess and its input");
      write(childAsset, "2");
      const result = await manifest(
        base,
        commit("change the subprocess input"),
      );
      expect(result.linuxMode).toBe("all");
      expect(result.reasons).toContain("dependency-inventory-uncertain");
      expect(result.tests).toContain(childCaller);
    });
  },
  10_000,
);

test("a child working directory with a same-named root file keeps discovery full", async () => {
  await withRepo(async ({ write, commit, manifest }) => {
    write(
      childCaller,
      [
        'import { fork } from "node:child_process";',
        'fork("./task.mjs", { cwd: "templates/delivery" });',
      ].join("\n"),
    );
    write(
      script,
      [
        'import { readFileSync } from "node:fs";',
        'readFileSync("value.json", "utf8");',
      ].join("\n"),
    );
    write("value.json", "0");
    write(childAsset, "1");
    const base = commit("seed competing root and child inputs");
    write(childAsset, "2");
    const result = await manifest(base, commit("change only the child input"));
    expect(result.linuxMode).toBe("all");
    expect(result.reasons).toContain("dependency-inventory-uncertain");
    expect(result.tests).toContain(childCaller);
  });
}, 10_000);

test("Changes requires full CI when the tested merge moves a docs edit into source", async () => {
  await withRepo(async ({ cwd, git, write, commit, manifest }) => {
    const docs = "docs/moved.ts";
    const source = "src/blocks/work/moved.ts";
    write(docs, "export const value = 1;");
    const ancestor = commit("seed documentation before the rename");
    git("checkout", "-qb", "head");
    write(docs, "export const value = 2;");
    const head = commit("edit documentation on the PR branch");
    expect(git("diff", "--name-only", ancestor, head)).toBe(docs);

    git("checkout", "-q", "base");
    git("mv", docs, source);
    const base = commit("move the file into source on the event base");
    git(
      "merge",
      "-q",
      "--no-ff",
      "-m",
      "merge the PR into the event base",
      head,
    );
    const tested = git("rev-parse", "HEAD");
    expect(git("diff", "--name-only", base, tested)).toBe(source);
    expect(git("show", tested + ":" + source)).toBe("export const value = 2;");

    const scope = (testedSha: string) =>
      runChanges(cwd, base, head, testedSha, "pull_request", source);

    expect((await manifest(base, head, tested)).scope).toBe("full");
    expect(scope(tested).stdout).toContain("scope=full\n");
    expect(scope(tested).stdout).toContain("comment_guard=true");
    expect(scope("").status).toBe(1);
    expect(scope(head).status).toBe(1);

    git("checkout", "-q", "--detach", head);
    expect(scope(head).stdout).toContain("scope=docs\n");
  });
}, 30_000);
