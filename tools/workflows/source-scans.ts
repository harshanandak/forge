import { resolve } from "node:path";

export const repositoryRoot = resolve(import.meta.dirname, "../..");
export const errorRetryTest = "test/contract/error-retry.test.ts";

const elsewhere = [
  "test/adapters/l4-config/fs-files.integration.test.ts",
  "test/blocks/l9-check/structure.integration.test.ts",
  "test/blocks/report/sharing-origin.integration.test.ts",
  "test/cloud/web/landing.test.ts",
  errorRetryTest,
  "test/core/operation-deadlines/declarations.test.ts",
  "test/surface/true-flags.integration.test.ts",
  "test/templates/delivery/skill-contract.test.ts",
  "test/tools/comment-guard-scope.test.ts",
  "test/tools/integration-schedule.test.ts",
  "test/tools/packed-scope.integration.test.ts",
  "test/tools/source-selection.test.ts",
];

export const leftOut: Readonly<Record<string, string>> = {
  "test/structure/ci-selection.integration.test.ts": "Builds repositories.",
  "test/structure/comment-diff.integration.test.ts": "Builds repositories.",
  "test/structure/no-comments.integration.test.ts":
    "Builds repositories; the lint step applies the rule to this tree.",
  "test/structure/repo-files.integration.test.ts": "Builds repositories.",
  "test/tools/affected-dependencies.integration.test.ts":
    "scanSync appears only in a fixture string.",
  "test/tools/test-shards.integration.test.ts":
    "Builds repositories; takes 10 seconds.",
};

export function sourceScans(): string[] {
  const guards = new Bun.Glob("test/structure/**/*.test.ts").scanSync(
    repositoryRoot,
  );
  return [...guards, ...elsewhere]
    .map((path) => path.replaceAll("\\", "/"))
    .filter((path) => !(path in leftOut))
    .sort();
}
