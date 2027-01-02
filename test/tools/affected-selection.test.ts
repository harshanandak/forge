import { expect, test } from "bun:test";
import {
  omittedSlowTests,
  slowFiles,
  slowAreas,
  selectAffectedTests,
} from "../../tools/ci/affected-domains.ts";
import { filterSlow, scopeOf } from "../../tools/ci/change-scope.ts";

const assembly = [
  "test/assembly/shared-store/shared-store.integration.test.ts",
  "test/contract/author.test.ts",
  "test/integration/cli.test.ts",
  "test/surface/cli.test.ts",
  "test/templates/delivery.test.ts",
];
const adapter = "test/adapters/process/process.test.ts";
const check = "test/blocks/l9-check/receipts.test.ts";
const work = [
  "test/blocks/l7-work/status.test.ts",
  "test/blocks/work/show.test.ts",
];
const reporter = "test/blocks/report/report.test.ts";
const boardConsumer = "test/blocks/board/consumer.test.ts";
const packed = "test/integration/packed.integration.test.ts";
const tests = [
  ...assembly,
  adapter,
  check,
  ...work,
  reporter,
  boardConsumer,
].sort();
const select = (paths: string[]) =>
  selectAffectedTests(paths, tests, (path) => scopeOf([path]) === "docs");

test("assembled blocks, adapters and templates contribute their cohorts and all packed journeys", () => {
  for (const [path, coarse] of [
    ["src/blocks/work/entry.cts", work],
    ["src/blocks/check/block.json", [check]],
    ["src/blocks/report/entry.ts", [reporter]],
    ["src/adapters/process/index.ts", [adapter]],
    ["templates/delivery/README.md", []],
  ] as const) {
    expect(select([path]), path).toEqual({
      tests: [...assembly, ...coarse].sort(),
      linuxPacked: "all",
    });
  }
}, 1_000);

test("changes to source tests select those tests while packed journeys keep their own selection", () => {
  expect(select([boardConsumer, "docs/guide.md"])).toEqual({
    tests: [boardConsumer],
    linuxPacked: "none",
  });
  expect(select([boardConsumer, packed])).toEqual({
    tests: [boardConsumer],
    linuxPacked: "all",
  });
}, 1_000);

test.each([
  "src/blocks/workbench/entry.ts",
  "src/adapters/process-extra/index.test.ts",
  "test/blocks/check/receipts.test.ts",
  "test/other/reader.test.ts",
  "test/assembly/fixtures/shared.test.ts",
  "src/assembly/providers.ts",
  "src/core/state/index.ts",
  ".github/workflows/ci.yml",
  "tools/ci/change-scope.ts",
  "templates/app/package.json",
  "src/blocks/work/tsconfig.build.json",
  "docs/writing-a-block.md",
])(
  "retains fallback when a known test is added alongside %s",
  (path) => {
    expect(select([path])).toBeUndefined();
    expect(select([boardConsumer, path])).toBeUndefined();
  },
  1_000,
);

test("editing either orientation timing sibling selects both", () => {
  const siblings = [
    "test/assembly/agent-config/orientation-speed.integration.test.ts",
    "test/assembly/agent-config/orientation.integration.test.ts",
  ].sort();
  for (const path of siblings) {
    expect(
      selectAffectedTests([path], siblings, () => false)?.tests,
      path,
    ).toEqual(siblings);
  }
}, 1_000);

test("the fifty highest recorded times have known areas and ties break by path", async () => {
  const { files } = (await Bun.file("test/timings.json").json()) as {
    files: Record<string, number>;
  };
  const slow = slowFiles(files);
  expect(slow).toHaveLength(50);
  for (const file of slow) expect(slowAreas(file), file).not.toHaveLength(0);
  expect(slowFiles({ b: 5, c: 7, a: 5 })).toEqual(["c", "a", "b"]);
}, 30_000);

test("only a ready dev PR without ci:windows can omit slow tests", () => {
  const dev = {
    base: "dev",
    cloud: "true",
    team: "true",
    draft: false,
    windows: false,
  };
  const input = { event: "pull_request", testedSha: "a".repeat(40), dev };
  expect(filterSlow(input)).toBe(true);
  for (const event of ["push", "workflow_dispatch", "schedule", "merge_group"])
    expect(filterSlow({ ...input, event })).toBe(false);
  for (const override of [
    { base: "main" },
    { base: "main", head: "dev" },
    { draft: true },
    { windows: true },
    { policy: "owner" },
  ])
    expect(filterSlow({ ...input, dev: { ...dev, ...override } })).toBe(false);
  expect(filterSlow({ ...input, dev: { ...dev, policy: "clean" } })).toBe(true);
  expect(filterSlow({ ...input, dev: { ...dev, policy: "flagged" } })).toBe(
    true,
  );
}, 30_000);

test("slow tests keep direct imports, area changes, fixtures, helpers and shared inputs", () => {
  const slow = work[0]!;
  const unmeasured = work[1]!;
  const source = "src/blocks/check/value.ts";
  const omit = (...paths: string[]) =>
    omittedSlowTests(
      [slow, unmeasured],
      paths,
      { [slow]: 42 },
      () => 'import "../../../src/blocks/check/value.ts";',
      () => false,
    );
  const unrelated = "src/blocks/memory/value.ts";
  expect(omit(unrelated)).toEqual([slow]);
  expect(omit()).toEqual([]);
  for (const path of [
    slow,
    source,
    "src/blocks/work/value.ts",
    "test/fixtures/data.json",
    "test/blocks/l7-work/helper.ts",
    "test/support/helper.ts",
    "test/timings.json",
    "unknown/file.ts",
    "package.json",
    "cloud/bun.lock",
    "pnpm-lock.yaml",
    "tsconfig.build.json",
    "bunfig.toml",
    "tools/ci/test-shards.ts",
    ".github/other.yml",
    "schemas/other.json",
    "src/hosted/other.ts",
  ])
    expect(omit(unrelated, path), path).toEqual([]);
}, 30_000);

test("mapped serve tests, adjacent fixtures, help fingerprints, schemas, ports and refusal reasons scope slow tests", () => {
  const workSlow = work[0]!;
  const reportSlow = reporter;
  const checkSlow = "test/tools/check-admit.integration.test.ts";
  const assemblySlow = "test/assembly/config-errors.integration.test.ts";
  const cloudSlow = "test/cloud/v3-import.test.ts";
  const all = [workSlow, reportSlow, checkSlow, assemblySlow, cloudSlow];
  const times = Object.fromEntries(all.map((file, i) => [file, 100 - i]));
  const omit = (paths: string[], source = "") =>
    omittedSlowTests(
      all,
      paths,
      times,
      () => source,
      () => false,
    );
  expect(omit(["test/serve/http.test.ts"])).toEqual(all);
  expect(omit(["test/assembly/help-fingerprints/cli.txt"])).toEqual([
    checkSlow,
  ]);
  expect(omit(["test/assembly/command-reply.fixture.ts"])).toEqual([checkSlow]);
  expect(
    omit(
      ["test/assembly/remote-ssh-host.fixture.ts"],
      'import "../assembly/remote-ssh-host.fixture.ts";',
    ),
  ).toEqual([]);
  expect(omit(["schemas/error.json"])).toEqual([]);
  expect(omit(["schemas/result.json"])).toEqual([]);
  expect(omit(["src/ports/reply-cache.ts"])).toEqual([]);
  expect(omit(["src/core/state/index.ts"])).toEqual([]);
  expect(omit(["src/contract/author.ts"])).toEqual([]);
  expect(omit(["src/generated/index.ts"])).toEqual([]);
  expect(omit(["src/blocks/mesh/index.ts"])).toEqual(all);
  expect(omit(["src/blocks/device/index.ts"])).toEqual(all);
  expect(omit(["src/blocks/policy/index.ts"])).toEqual(all);
  expect(omit(["src/serve/http.ts"])).toEqual(all);
  expect(omit(["src/hosted/refusal-reasons.ts"])).toEqual([
    reportSlow,
    checkSlow,
    assemblySlow,
  ]);
}, 30_000);
