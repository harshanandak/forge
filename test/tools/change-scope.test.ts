import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { classifyChange, scopeOf } from "../../tools/ci/change-scope.ts";

test("the classifier self-test runs without CI diff environment variables", () => {
  const script = fileURLToPath(
    new URL("../../tools/ci/change-scope.ts", import.meta.url),
  );
  const result = spawnSync(process.execPath, [script, "--self-test"], {
    env: {},
    encoding: "utf8",
    timeout: 5_000,
    windowsHide: true,
  });

  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe("change-scope self-test passed");
}, 10_000);

test.each([
  "docs/architecture.md",
  "docs/reference/example.json",
  "AGENTS.md",
  "CODING_STANDARDS.md",
  "migrations/README.md",
])(
  "documentation allowlist: %s",
  (path) => {
    expect(scopeOf([path])).toBe("docs");
  },
  1000,
);

test.each([
  "templates/delivery/skills/forge-build/SKILL.md",
  "tools/lane-brief.md",
  "test/project/fixtures/README.md",
  "README.md",
  "docs/writing-a-block.md",
  ".github/pull_request_template.md",
])(
  "H1: consumed Markdown requires full CI: %s",
  (path) => {
    expect(scopeOf([path])).toBe("full");
  },
  1000,
);

test("H3: an empty diff requires full CI", () => {
  expect(scopeOf([])).toBe("full");
  expect(scopeOf([""])).toBe("full");
}, 1000);

test.each([
  "LICENSE",
  "CREDITS",
  "unknown.md",
  "unknown/path",
  "src/index.ts",
  "src/README.md",
  "src/blocks/example/README.md",
  "src/blocks/check/README.md",
  "src/adapters/process/README.md",
  "src/blocks/README.md.ts",
  "tools/ci/change-scope.ts",
  "tools/ci/legs.ts",
  "tools/ci/test-shards.ts",
  "tools/ci/source-selection.ts",
  "tools/ci/node-sensitive.ts",
  "tools/ci/ci-record.ts",
  ".github/workflows/ci.yml",
  "test/timings.json",
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "tsconfig.json",
  ".gitattributes",
  ".editorconfig",
  ".gitignore",
  ".forge/config.yaml",
  "bin/forge.ts",
  "schemas/example.json",
  "examples/hello-block/README.md",
  "migrations/example.md",
])(
  "unknown or shared paths require full CI: %s",
  (path) => {
    expect(scopeOf([path])).toBe("full");
    expect(scopeOf(["docs/architecture.md", path])).toBe("full");
  },
  1000,
);

test("a mixed change takes the widest scope regardless of order", () => {
  expect(scopeOf(["AGENTS.md", "src/index.ts"])).toBe("full");
  expect(scopeOf(["src/index.ts", "AGENTS.md"])).toBe("full");
}, 1000);

const diff = {
  BASE_SHA: "a".repeat(40),
  HEAD_SHA: "b".repeat(40),
  COMMENT_GUARD_PATHS: "tools/checks tools/lint package.json",
};
const noRisks = { windows: false, windows_acl: false, comment_guard: false };
const allRisks = { windows: true, windows_acl: true, comment_guard: true };

test("PR and merge group classify their own diff while merge groups keep full scope", () => {
  for (const [event, scope] of [
    ["pull_request", "docs"],
    ["merge_group", "full"],
  ] as const) {
    const read = (base: string, head: string) => {
      expect([base, head]).toEqual([diff.BASE_SHA, diff.HEAD_SHA]);
      return ["docs/reference/readme.md"];
    };
    expect(classifyChange({ ...diff, EVENT: event }, read)).toEqual({
      scope,
      ...noRisks,
    });
  }
  expect(
    classifyChange({ ...diff, EVENT: "merge_group" }, () => [
      "tools/checks/no-comments.ts",
    ]),
  ).toEqual({
    scope: "full",
    windows: true,
    windows_acl: false,
    comment_guard: true,
  });
}, 1_000);

test("push and schedule select all jobs without reading a diff", () => {
  for (const event of ["push", "schedule"]) {
    expect(
      classifyChange({ EVENT: event }, () => {
        throw new Error("unexpected diff");
      }),
    ).toEqual({ scope: "full", ...allRisks });
  }
}, 1_000);

test("Changes refuses unknown events, invalid diff inputs and failed Git reads", () => {
  for (const event of ["pull_request", "merge_group"]) {
    for (const missing of [
      { BASE_SHA: "" },
      { HEAD_SHA: "--help" },
      { COMMENT_GUARD_PATHS: " " },
    ]) {
      expect(() =>
        classifyChange({ ...diff, EVENT: event, ...missing }, () => []),
      ).toThrow();
    }
    expect(() =>
      classifyChange({ ...diff, EVENT: event }, () => {
        throw new Error("failed Git read");
      }),
    ).toThrow("failed Git read");
  }
  expect(() =>
    classifyChange({ EVENT: "workflow_dispatch" }, () => []),
  ).toThrow();
}, 1_000);
