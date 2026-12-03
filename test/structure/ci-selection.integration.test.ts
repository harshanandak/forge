import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { classifyChangeManifest } from "../../tools/ci/change-scope.ts";

const workValue = "src/blocks/work/value.ts";
const oldValue = "src/blocks/work/old.ts";
const checkValue = "src/blocks/check/value.ts";
const memoryValue = "src/blocks/memory/index.ts";
const crossBlock = "test/blocks/memory/cross.integration.test.ts";
const formerReader = "test/blocks/agent/former.test.ts";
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
      commentGuardPaths: [checkValue],
      selectAffected: true as const,
    };
    return classifyChangeManifest(input, cwd);
  };
  return { cwd, git, write, commit, ancestor, manifest };
}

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
    const base = commit("drop the former reader on base");
    git("merge", "-q", "--no-ff", "--no-commit", head);
    write(checkValue, "export const value = 2;");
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
      ["tsconfig.json", '{"extends":"./other.json"}'],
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
