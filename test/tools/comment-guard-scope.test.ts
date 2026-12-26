import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { expect, test } from "bun:test";
import { classifyChange } from "../../tools/ci/change-scope.ts";

const diff = {
  BASE_SHA: "a".repeat(40),
  HEAD_SHA: "b".repeat(40),
  COMMENT_GUARD_PATHS: "tools/checks tools/lint package.json",
};

const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
const pushPaths = [
  workflow.match(/COMMENT_GUARD_PATHS: >-\n((?: {4}.+\n)+)/)?.[1],
  ...Array.from(
    workflow.matchAll(/COMMENT_GUARD_PATHS\+="([^"]+)"/g),
    (m) => m[1],
  ),
]
  .join(" ")
  .trim()
  .replace(/\s+/g, " ");
const selectsGuard = (path: string) =>
  classifyChange(
    {
      ...diff,
      EVENT: "push",
      VERIFIED_BEFORE: diff.BASE_SHA,
      COMMENT_GUARD_PATHS: pushPaths,
    },
    () => [path],
  ).comment_guard;

test.each([
  "tsconfig.json",
  "src/contract/env-value.ts",
  "tools/gen/preload.ts",
])(
  "main selects Windows comment admission for %s",
  (path) => expect(selectsGuard(path)).toBe(true),
  1000,
);

test("main skips Windows comment admission for ordinary docs", () => {
  expect(selectsGuard("docs/architecture.md")).toBe(false);
}, 1000);

test("main covers repository imports of Windows comment admission", () => {
  const inputs = new Set([
    "tools/check-admit.ts",
    "test/structure/no-comments.integration.test.ts",
    "tools/gen/preload.ts",
    "tools/lint/no-comments.ts",
  ]);
  const scanner = new Bun.Transpiler({ loader: "ts" });
  for (const file of inputs) {
    if (!file.endsWith(".ts")) continue;
    for (const { path } of scanner.scan(readFileSync(file, "utf8")).imports)
      if (path.startsWith("."))
        inputs.add(posix.join(posix.dirname(file), path));
  }
  expect([...inputs].filter((path) => !selectsGuard(path))).toEqual([]);
}, 1000);
