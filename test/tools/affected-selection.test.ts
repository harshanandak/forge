import { expect, test } from "bun:test";
import { selectAffectedTests } from "../../tools/ci/affected-domains.ts";
import { scopeOf } from "../../tools/ci/change-scope.ts";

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
const accountsConsumer = "test/blocks/accounts/consumer.test.ts";
const packed = "test/integration/packed.integration.test.ts";
const tests = [
  ...assembly,
  adapter,
  check,
  ...work,
  reporter,
  accountsConsumer,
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
  expect(select([accountsConsumer, "docs/guide.md"])).toEqual({
    tests: [accountsConsumer],
    linuxPacked: "none",
  });
  expect(select([accountsConsumer, packed])).toEqual({
    tests: [accountsConsumer],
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
    expect(select([accountsConsumer, path])).toBeUndefined();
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
