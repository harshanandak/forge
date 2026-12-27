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

function trackedFiles(pathspec: string): string[] {
  return execFileSync(gitExecutable(), ["ls-files", "-z", pathspec], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 5_000,
    windowsHide: true,
  })
    .split("\0")
    .filter(Boolean);
}

function compilerInputs(...args: string[]): string[] {
  return execFileSync(
    process.execPath,
    [
      join(repoRoot, "node_modules/typescript/bin/tsc"),
      ...["--listFilesOnly", ...args],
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

test("a change that packs nothing is classified although a cloud file holds long encoded text", () => {
  expect(packed("docs/reference/cloud.md")).toBe(false);
}, 30_000);

test("every compiled file outside src and every cloud file a packed test uses selects the packed tests, and no other cloud file does", () => {
  expect(packageJson.scripts.build).toBe(
    projects.map((project) => `tsc -p ${project}`).join(" && "),
  );
  const shipped = projects.flatMap((project) => compilerInputs("-p", project));
  expect(shipped).toContain("cloud/src/serve-bridge.ts");
  expect(shipped).toContain("bin/forge.ts");
  expect(
    shipped.filter((path) => !path.startsWith("src/") && !packed(path)),
  ).toEqual([]);

  const usedCloudFiles = compilerInputs(
    ...["--ignoreConfig", "--module", "nodenext"],
    ...trackedFiles("test/*packed.integration.test.ts"),
  ).filter((path) => path.startsWith("cloud/"));
  expect(usedCloudFiles).toContain("cloud/conformance/storage.ts");
  expect(usedCloudFiles.filter((path) => !packed(path))).toEqual([]);

  const needed = new Set([...shipped, ...usedCloudFiles]);
  const otherCloudFiles = trackedFiles("cloud").filter(
    (path) => !needed.has(path),
  );
  expect(otherCloudFiles.length).toBeGreaterThan(0);
  expect(otherCloudFiles.filter(packed)).toEqual([]);
}, 30_000);
