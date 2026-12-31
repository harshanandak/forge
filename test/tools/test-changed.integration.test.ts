import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const tools = "test/tools/changed.test.ts";
const serial = "test/tools/lane.integration.test.ts";
const memory = "test/blocks/memory/changed.test.ts";
const upstream = "refs/remotes/origin/main";
const roots: string[] = [];

function fixture() {
  const pkg = JSON.parse(readFileSync(resolve("package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  const work = realpathSync.native(
    mkdtempSync(join(tmpdir(), "forge-test-changed-")),
  );
  roots.push(work);
  const scripts = {
    "test:changed": pkg.scripts["test:changed"]!.replace(
      "tools/test-changed.ts",
      '"$CHANGED_RUNNER"',
    ),
    build: "bun -e 'console.log(\"BUILD_ONCE\")'",
  };
  const write = (path: string, contents: string) => {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), contents);
  };
  const run = (command: string, args: string[]) => {
    const result = spawnSync(command, args, {
      cwd: work,
      env: {
        ...process.env,
        GITHUB_BASE_REF: "main",
        GITHUB_EVENT_NAME: "",
        GITHUB_EVENT_PATH: "",
        CHANGED_RUNNER: resolve("tools/test-changed.ts"),
      },
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
    });
    expect(result.error).toBeUndefined();
    return {
      code: result.status,
      output: `${result.stdout}\n${result.stderr}`,
    };
  };
  const git = (...args: string[]) => {
    const result = run("git", args);
    expect(result.code, result.output).toBe(0);
    return result.output.trim();
  };
  const selected = (output: string) =>
    [...output.matchAll(/^SELECTED:(.+)\r?$/gm)]
      .map((match) => match[1]!.trim())
      .sort();
  const packed = "test/integration/changed/packed.integration.test.ts";
  const fixtures = [
    [tools, "../../tools/changed.ts"],
    [serial, "../../tools/serial.ts"],
    [memory, "../../../src/blocks/memory/changed.ts"],
    ["test/core/state/changed.test.ts", "../../../src/core/state/changed.ts"],
    [packed, "../../../tools/changed.ts"],
  ] as const;
  write("package.json", JSON.stringify({ type: "module", scripts }));
  for (const source of [
    "tools/changed.ts",
    "tools/serial.ts",
    "src/blocks/memory/changed.ts",
    "src/core/state/changed.ts",
  ])
    write(source, "export const value = true;\n");
  for (const [path, source] of fixtures)
    write(
      path,
      `import {test,expect} from "bun:test"; import {value} from ${JSON.stringify(source)}; test("selection",()=>{console.log(${JSON.stringify(`SELECTED:${path}`)});expect(value).toBe(true)},1000);`,
    );
  git("init", "-q", "-b", "topic");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.test");
  git("add", ".");
  git("commit", "-qm", "base");
  git("update-ref", upstream, "HEAD");

  const check = (expected: string[], code = 0, ...ignored: string[]) => {
    const result = run(process.execPath, [
      ...["run", "test:changed"],
      ...ignored.flatMap((path) => ["--path-ignore-patterns", path]),
    ]);
    expect(result.code, result.output).toBe(code);
    expect(result.output.match(/^BUILD_ONCE\r?$/gm)).toHaveLength(1);
    expect(selected(result.output), result.output).toEqual(expected.sort());
  };
  return { write, git, run, selected, check, scripts, work };
}

describe("test:changed", () => {
  afterEach(() => {
    for (const work of roots.splice(0))
      rmSync(work, { recursive: true, force: true });
  });

  test("selects affected tools or memory tests, excludes packed journeys and preserves failures", () => {
    const { write, git, run, selected, check, scripts } = fixture();
    write("tools/changed.ts", "export const value = !false;\n");
    check([tools]);
    write("tools/serial.ts", "export const value = !false;\n");
    check([serial], 0, tools);
    git("restore", "tools/changed.ts", "tools/serial.ts");
    write("src/blocks/memory/changed.ts", "export const value = !false;\n");
    check([memory]);

    const empty = run(process.execPath, [
      "test",
      "--timeout",
      "30000",
      `--changed=${git("merge-base", "--all", "HEAD", upstream)}`,
      serial,
    ]);
    expect(empty.code, empty.output).toBe(0);
    expect(selected(empty.output)).toEqual([]);

    git("restore", "src/blocks/memory/changed.ts");
    write("tools/serial.ts", "export const value = !false;\n");
    check([serial]);
    write("tools/serial.ts", "export const value = false;\n");
    check([serial], 1);
    write("tools/changed.ts", "export const value = false;\n");
    check([tools], 1);
    git("restore", "tools/serial.ts");
    check([tools], 1);

    write(
      "package.json",
      JSON.stringify({
        scripts: { ...scripts, build: "bun -e 'process.exit(1)'" },
      }),
    );
    const failedBuild = run(process.execPath, ["run", "test:changed"]);
    expect(failedBuild.code, failedBuild.output).toBe(1);
    expect(selected(failedBuild.output)).toEqual([]);

    write(
      "package.json",
      JSON.stringify({ scripts: { build: scripts.build } }),
    );
    const missing = run(process.execPath, ["run", "test:changed"]);
    expect(missing.code, missing.output).not.toBe(0);
    expect(selected(missing.output)).toEqual([]);
  }, 30_000);

  test("ignores upstream-only edits while selecting committed, staged and unstaged branch edits", () => {
    const { git, write, check } = fixture();
    git("switch", "-qc", "upstream");
    write("src/core/state/changed.ts", "export const value = false;\n");
    git("commit", "-qam", "upstream only");
    git("update-ref", upstream, "HEAD");
    git("switch", "-q", "topic");
    check([]);
    write("tools/changed.ts", "export const value = !false;\n");
    git("commit", "-qam", "branch only");
    check([tools]);
    write("tools/serial.ts", "export const value = !false;\n");
    git("add", "tools/serial.ts");
    write("src/blocks/memory/changed.ts", "export const value = !false;\n");
    check([tools, serial, memory]);
  }, 30_000);

  test("refuses missing, unrelated or ambiguous history before selecting tests", () => {
    const { git, write, check, work } = fixture();
    write("tools/changed.ts", "export const value = !false;\n");
    git("update-ref", "-d", upstream);
    check([], 1);
    git("branch", "origin/main");
    check([], 1);

    const commit = (...parents: string[]) =>
      git(
        "commit-tree",
        "HEAD^{tree}",
        "-m",
        "fixture",
        ...parents.flatMap((parent) => ["-p", parent]),
      );
    const other = commit();
    git("update-ref", upstream, other);
    check([], 1);

    const left = commit("HEAD", other);
    const right = commit(other, "HEAD");
    git("update-ref", upstream, left);
    git("update-ref", "HEAD", right);
    expect(git("merge-base", "--all", left, right).split("\n")).toHaveLength(2);
    check([], 1);

    rmSync(join(work, ".git"), { recursive: true });
    check([], 1);
  }, 30_000);

  test("refuses incomplete history and a missing or corrupt Git index", () => {
    const { git, write, check, work } = fixture();
    write("tools/changed.ts", "export const value = !false;\n");
    write(".git/shallow", `${git("rev-parse", "HEAD")}\n`);
    check([], 1);
    rmSync(join(work, ".git/shallow"));
    rmSync(join(work, ".git/index"));
    check([], 1);
    write(".git/index", "invalid");
    check([], 1);
  }, 30_000);
});
