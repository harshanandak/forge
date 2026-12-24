import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { isAbsolute, join, relative, resolve } from "node:path";
import packageJson from "../../package.json" with { type: "json" };
import { classifyChange } from "../../tools/ci/change-scope.ts";
import { gitExecutable } from "../../tools/git-executable.ts";

const repoRoot = resolve(import.meta.dirname, "../..");
const projects = ["tsconfig.build.json", "tsconfig.serve-bridge.json"];

const packed = (path: string) =>
  classifyChange(
    {
      EVENT: "pull_request",
      BASE_SHA: "a".repeat(40),
      HEAD_SHA: "b".repeat(40),
      COMMENT_GUARD_PATHS: "package.json",
    },
    () => [path],
  ).packed;

function compilerInputs(project: string): string[] {
  return execFileSync(
    process.execPath,
    [
      join(repoRoot, "node_modules/typescript/bin/tsc"),
      ...["-p", project, "--listFilesOnly"],
    ],
    { cwd: repoRoot, encoding: "utf8", timeout: 10_000, windowsHide: true },
  )
    .split(/\r?\n/)
    .filter(Boolean)
    .map((path) => relative(repoRoot, path).replaceAll("\\", "/"))
    .filter(
      (path) =>
        !isAbsolute(path) && !/^\.\.\/|(?:^|\/)node_modules\//.test(path),
    );
}

test("every source the compiler puts in the package selects the packed tests, and no other cloud file does", () => {
  expect(packageJson.scripts.build).toBe(
    projects.map((project) => `tsc -p ${project}`).join(" && "),
  );
  const shipped = new Set(projects.flatMap(compilerInputs));
  expect([...shipped]).toContain("cloud/src/serve-bridge.ts");
  expect([...shipped]).toContain("bin/forge.ts");
  expect([...shipped].filter((path) => !packed(path))).toEqual([]);

  const otherCloudFiles = execFileSync(
    gitExecutable(),
    ["ls-files", "-z", "cloud"],
    { cwd: repoRoot, encoding: "utf8", timeout: 5_000, windowsHide: true },
  )
    .split("\0")
    .filter((path) => path !== "" && !shipped.has(path));
  expect(otherCloudFiles.length).toBeGreaterThan(0);
  expect(otherCloudFiles.filter(packed)).toEqual([]);
}, 30_000);
