import { expect, test } from "bun:test";
import { statSync } from "node:fs";
import packageJson from "../../package.json" with { type: "json" };
import {
  classifyChange,
  nativePackageScope,
  nativeScope,
  scopeOf,
} from "../../tools/ci/change-scope.ts";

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
  "bin/install-native.ts",
  "src/adapters/process/probe.ts",
  "src/adapters/package-manager/install-script.ts",
  "src/assembly/install-native.ts",
  "test/tools/release/install-native-proof.ts",
  "test/tools/release/install-native.integration.test.ts",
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
const noRisks = { windows: false, comment_guard: false };
const allRisks = { windows: true, comment_guard: true };
const noSubsystems = { cloud: false, team: false };
const allSubsystems = { cloud: true, team: true };
const cloudOnly = { cloud: true, team: false };
const teamOnly = { cloud: false, team: true };
const cloudAndTeam = { cloud: true, team: true };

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
      native: false,
      native_packages: false,
      packed: false,
    });
  }
  expect(
    classifyChange({ ...diff, EVENT: "merge_group" }, () => [
      "tools/checks/no-comments.ts",
    ]),
  ).toEqual({
    scope: "full",
    windows: true,
    comment_guard: true,
    ...allSubsystems,
    native: false,
    native_packages: false,
    packed: true,
  });
  expect(
    classifyChange({ ...diff, EVENT: "merge_group" }, () => [
      "team/directory.ts",
    ]),
  ).toMatchObject(allSubsystems);
  expect(
    classifyChange({ ...diff, EVENT: "pull_request" }, () => [
      "team/directory.ts",
    ]),
  ).toMatchObject(teamOnly);
}, 1_000);

test("parity-only changes select native client without native packaging", () => {
  expect(nativeScope(["test/parity/matrix.ts"])).toBe(true);
  expect(nativePackageScope(["test/parity/matrix.ts"])).toBe(false);
  expect(
    classifyChange({ ...diff, EVENT: "pull_request" }, () => [
      "test/parity/matrix.ts",
    ]),
  ).toMatchObject({ native: true, native_packages: false });
}, 1_000);

test("parity plus native changes select both native client and native packaging", () => {
  const paths = ["test/parity/matrix.ts", "native/client/src/main.rs"];
  expect(nativeScope(paths)).toBe(true);
  expect(nativePackageScope(paths)).toBe(true);
  expect(
    classifyChange({ ...diff, EVENT: "pull_request" }, () => paths),
  ).toMatchObject({ native: true, native_packages: true });
}, 1_000);

test.each([
  "native/client/src/main.rs",
  "native/client/rust-toolchain.toml",
  "tools/release/native-packages.ts",
  "tools/release/packed-manifest.ts",
  "src/assembly/daemon-client.ts",
  "src/version.ts",
  "bin/forge.ts",
  "bin/install-native.ts",
  "src/adapters/process/probe.ts",
  "src/adapters/package-manager/install-script.ts",
  "src/assembly/install-native.ts",
  "test/tools/release/install-native-proof.ts",
  "test/tools/release/install-native.integration.test.ts",
  ".github/workflows/ci.yml",
])(
  "native packaging input %s selects both native jobs",
  (path) => {
    expect(nativeScope([path])).toBe(true);
    expect(nativePackageScope([path])).toBe(true);
    expect(
      classifyChange({ ...diff, EVENT: "pull_request" }, () => [path]),
    ).toMatchObject({ native: true, native_packages: true });
  },
  1_000,
);

test.each([
  "src/assembly/daemon.ts",
  "src/assembly/daemon/nested.ts",
  ".github/workflows/ci-macos-nightly.yml",
  "src/index.ts",
])(
  "non-native input %s does not select the native job",
  (path) => {
    expect(nativeScope([path])).toBe(false);
    expect(nativePackageScope([path])).toBe(false);
    expect(
      classifyChange({ ...diff, EVENT: "pull_request" }, () => [path]),
    ).toMatchObject({ native: false, native_packages: false });
  },
  1_000,
);

test("native selection is empty for an empty diff and conservative for an unavailable diff", () => {
  expect(nativeScope([])).toBe(false);
  expect(nativePackageScope([])).toBe(false);
  expect(nativeScope(null)).toBe(true);
  expect(nativePackageScope(null)).toBe(true);
  expect(
    classifyChange({ ...diff, EVENT: "pull_request" }, () => []),
  ).toMatchObject({ native: false, native_packages: false });
  expect(
    classifyChange({ ...diff, EVENT: "pull_request" }, () => null),
  ).toMatchObject({ native: true, native_packages: true });
}, 1_000);

test("scheduled runs select no source jobs and never read a diff", () => {
  for (const run of ["mac", "packages"]) {
    expect(
      classifyChange({ EVENT: "schedule", SCHEDULED_RUN: run }, () => {
        throw new Error("unexpected diff");
      }),
    ).toEqual({
      scope: "none",
      windows: false,
      comment_guard: false,
      ...allSubsystems,
      native: false,
      native_packages: run === "packages",
      packed: false,
    });
  }
}, 1_000);

test("push and a full run select all jobs without reading a diff", () => {
  for (const event of ["push", "workflow_dispatch"]) {
    expect(
      classifyChange({ EVENT: event }, () => {
        throw new Error("unexpected diff");
      }),
    ).toEqual({
      scope: "full",
      ...allRisks,
      ...allSubsystems,
      native: true,
      native_packages: true,
      packed: true,
    });
  }
}, 1_000);

const packed = (paths: readonly string[] | null) =>
  classifyChange({ ...diff, EVENT: "pull_request" }, () => paths).packed;

test.each([
  "bin/forge.ts",
  "bin/removed.ts",
  "src/adapters/http/index.ts",
  "src/adapters/mcp-transport/index.ts",
  "src/assembly/cloud-binding.ts",
  "src/assembly/cloud-state-client.ts",
  "src/assembly/remote-connect.ts",
  "src/assembly/daemon-client.ts",
  "src/assembly/early-exit.ts",
  "src/assembly/index.ts",
  "src/assembly/mcp.ts",
  "src/blocks/cloud/forge.block.json",
  "src/contract/failure.ts",
  "src/surface/cli.ts",
  "schemas/state.json",
  "templates/delivery/forge.template.json",
  "cloud/src/serve-bridge.ts",
  "cloud/src/project.ts",
  "package.json",
  "bun.lock",
  "tsconfig.build.json",
  "tsconfig.serve-bridge.json",
  "tools/bundle-cli.ts",
  "tools/bundle-work-primitives.ts",
  "tools/bundle-yaml.ts",
  "tools/release/packed-manifest.ts",
  "tools/pack-smoke/api.mjs",
  ".github/workflows/ci.yml",
  ".github/actions/journey-setup/action.yml",
  "tools/ci/change-scope.ts",
  "tools/ci/packed-scope.ts",
  "test/assembly/cloud-dist/packed.integration.test.ts",
  "test/blocks/removed/packed.integration.test.ts",
  "test/integration/packed-consumer.ts",
  "test/assembly/cloud-dist/fixture.ts",
  "test/assembly/cloud-dist/tracker.fixture.ts",
  "test/assembly/cloud-fixture.ts",
  "test/node-fixtures/work/journeys.mjs",
])(
  "%s selects the packed tests",
  (path) => {
    expect(packed([path])).toBe(true);
    expect(packed(["docs/reference/cloud.md", path])).toBe(true);
  },
  1_000,
);

test.each([
  "cloud/conformance/serve.ts",
  "docs/reference/cloud.md",
  "AGENTS.md",
  "test/tools/change-scope.test.ts",
  "test/assembly/cloud-login.test.ts",
  "src/assembly/mesh-node.ts",
  "src/assembly/doctor.ts",
  "src/blocks/check/README.md",
  "src/blocks/cloud/README.md",
  "src/core/state/index.ts",
  "tools/bench/cli-speed.ts",
  "tools/ci/node-sensitive.ts",
  "tools/lane.ts",
  ".github/workflows/tests.yml",
])(
  "%s alone does not select the packed tests",
  (path) => {
    expect(packed([path])).toBe(false);
  },
  1_000,
);

test("the source files of both changes that broke main select the packed tests", () => {
  expect(
    packed(["src/assembly/cloud-binding.ts", "src/assembly/store-exclude.ts"]),
  ).toBe(true);
  expect(
    packed(["src/adapters/http/index.ts", "test/cloud/retry-advice.test.ts"]),
  ).toBe(true);
}, 1_000);

test("packed selection is empty for an empty diff and conservative for an unavailable diff", () => {
  expect(packed([])).toBe(false);
  expect(packed(null)).toBe(true);
}, 1_000);

test("every published file and package build script selects the packed tests", () => {
  const { files, scripts } = packageJson as {
    files: string[];
    scripts: Record<string, string>;
  };
  const repoRoot = new URL("../../", import.meta.url);
  const shipped = files
    .filter((entry) => entry !== "dist")
    .map((entry) =>
      statSync(new URL(entry, repoRoot)).isDirectory()
        ? entry + "/added.json"
        : entry,
    );
  const built = ["gen", "build", "postbuild", "test:pack"].flatMap(
    (name) =>
      scripts[name]!.match(/(?:tools\/[\w./-]+|tsconfig[\w.-]+)/g) ?? [],
  );
  expect(shipped.length).toBeGreaterThan(0);
  expect(built.length).toBeGreaterThan(0);
  expect([...shipped, ...built].filter((path) => !packed([path]))).toEqual([]);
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
  for (const unknown of [
    { EVENT: "repository_dispatch" },
    { EVENT: "schedule" },
    { EVENT: "schedule", SCHEDULED_RUN: "full" },
  ])
    expect(() => classifyChange(unknown, () => [])).toThrow();
}, 1_000);

test.each([
  ["docs/reference/ci-tiers.md", noSubsystems],
  ["docs/writing-a-block.md", noSubsystems],
  ["docs/reference/cloud.md", allSubsystems],
  ["docs/reference/example.json", allSubsystems],
  ["src/blocks/memory/index.cts", cloudOnly],
  ["cloud/src/store.ts", cloudOnly],
  ["team/directory.ts", teamOnly],
  ["src/core/state/index.ts", cloudOnly],
  ["src/adapters/board-http/index.ts", allSubsystems],
  ["src/blocks/board/forge.block.json", cloudOnly],
  ["src/ports/identity.ts", cloudAndTeam],
  ["src/ports/identity-mint.ts", cloudAndTeam],
  ["src/contract/naming.ts", cloudOnly],
  ["schemas/state.json", cloudOnly],
  ["tools/cloud-to-local-delta.ts", allSubsystems],
  ["resources/fixture.dat", allSubsystems],
  [".github/workflows/ci.yml", allSubsystems],
  ["bun.lock", allSubsystems],
  ["cloud/bun.lock", cloudOnly],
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

test("unavailable, empty or mixed diffs keep subsystem checks selected", () => {
  for (const paths of [null, [], ["docs/reference/ci-tiers.md", "data.bin"]])
    expect(
      classifyChange({ ...diff, EVENT: "pull_request" }, () => paths),
    ).toMatchObject({ scope: "full", ...allSubsystems });
}, 1_000);

test("non-Markdown documentation selects subsystems without changing the legacy tier", () => {
  expect(
    classifyChange({ ...diff, EVENT: "pull_request" }, () => ["docs/moved.ts"]),
  ).toEqual({
    scope: "docs",
    ...noRisks,
    ...allSubsystems,
    native: false,
    native_packages: false,
    packed: false,
  });
}, 1_000);

test("main compares the entire push only after successful predecessor CI", () => {
  const push = { ...diff, EVENT: "push", VERIFIED_BEFORE: diff.BASE_SHA };
  expect(
    classifyChange(push, () => ["cloud/src/issue-commands.ts"]).windows,
  ).toBe(true);
  const select = (paths: string[] | null) =>
    classifyChange(push, (before, head) => {
      expect([before, head]).toEqual([diff.BASE_SHA, diff.HEAD_SHA]);
      return paths;
    }).comment_guard;
  expect(select(["docs/a.md", "src/index.ts"])).toBe(false);
  expect(select(["tools/checks/a.ts", "docs/b.md"])).toBe(true);
  expect(select(null)).toBe(true);
  for (const override of [
    { BASE_SHA: "" },
    { BASE_SHA: "0".repeat(40), VERIFIED_BEFORE: "0".repeat(40) },
    { VERIFIED_BEFORE: "" },
    { VERIFIED_BEFORE: "c".repeat(40) },
  ])
    expect(
      classifyChange({ ...push, ...override }, () => []).comment_guard,
    ).toBe(true);
}, 1000);
