import { expect, test } from "bun:test";
import { classifyChange, scopeOf } from "../../tools/ci/change-scope.ts";
import { listRepoFiles } from "../structure/lib/repo.ts";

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
  "docs-old/guide.md",
  "migrations/README.md.bak",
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
const noSubsystems = { cloud: false, hub: false, team: false };
const allSubsystems = { cloud: true, hub: true, team: true };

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
      ...noSubsystems,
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
    ...noSubsystems,
  });
}, 1_000);

test("push and schedule select all jobs without reading a diff", () => {
  for (const event of ["push", "schedule"]) {
    expect(
      classifyChange({ EVENT: event }, () => {
        throw new Error("unexpected diff");
      }),
    ).toEqual({ scope: "full", ...allRisks, ...allSubsystems });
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

test.each([
  ["docs/writing-a-block.md", noSubsystems],
  ["src/blocks/memory/index.cts", noSubsystems],
  ["cloud/src/store.ts", { ...noSubsystems, cloud: true }],
  ["hub/src/main.ts", { ...noSubsystems, hub: true, windows_acl: true }],
  ["team/directory.ts", { ...noSubsystems, team: true }],
  ["src/core/state/index.ts", { ...noSubsystems, cloud: true }],
  [
    "src/adapters/board-http/index.ts",
    { ...noSubsystems, hub: true, windows_acl: true },
  ],
  [
    "src/blocks/board/forge.block.json",
    { ...noSubsystems, hub: true, windows_acl: true },
  ],
  ["src/ports/identity.ts", { ...noSubsystems, cloud: true, team: true }],
  ["src/ports/identity-mint.ts", { ...noSubsystems, cloud: true, team: true }],
  [
    "src/contract/naming.ts",
    { ...noSubsystems, cloud: true, hub: true, windows_acl: true },
  ],
  [".github/workflows/ci.yml", allSubsystems],
  ["bun.lock", allSubsystems],
  ["cloud/bun.lock", allSubsystems],
  ["hub/bun.lock", allSubsystems],
  ["hub/tsconfig.json", allSubsystems],
  ["tsconfig.build.json", allSubsystems],
  ["tsconfig.team.json", allSubsystems],
] as const)(
  "selects guarded subsystems when %s changes",
  (path, expected) => {
    expect(
      classifyChange({ ...diff, EVENT: "pull_request" }, () => [path]),
    ).toMatchObject(expected);
  },
  1_000,
);

test("subsystem source, schema and generator paths stay in CI scope", () => {
  const files = listRepoFiles();
  for (const [subsystem, paths] of [
    ["cloud", /^(?:cloud|schemas|tools\/gen)\//],
    ["hub", /^hub\//],
    ["team", /^team\//],
  ] as const) {
    const inputs = files.filter((path) => paths.test(path));
    expect(inputs.length, subsystem).toBeGreaterThan(0);
    for (const input of inputs)
      expect(
        classifyChange({ ...diff, EVENT: "pull_request" }, () => [input])[
          subsystem
        ],
        input,
      ).toBe(true);
  }
}, 1_000);
