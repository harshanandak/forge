import { expect, test } from "bun:test";
import { windowsRisk } from "../../tools/ci/windows-risk.ts";

const guards = ["tools/checks", "tools/git-executable.ts", "package.json"];
const none = { windows: false, windows_acl: false, comment_guard: false };
const windows = { ...none, windows: true };
const acl = { ...windows, windows_acl: true };
const comment = { ...windows, comment_guard: true };
const all = { ...acl, comment_guard: true };

test.each([
  ["src/index.ts", none],
  ["docs/src/adapters/process/help.md", none],
  ["new-platform/windows-spawn.ts", windows],
  ["new-root-input.txt", windows],
  ["src/adapters/processors/index.ts", windows],
  ["tools/ci-archive/check.ts", windows],
  ["tools/checks-extra/no-comments.ts", windows],
  ["tools/git-executable.ts.old", windows],
  ["src/adapters/process/executable.ts", windows],
  ["src/adapters/fs/private.ts", windows],
  ["src/adapters/store-sqlite/private-files.ts", windows],
  ["src/ports/private-files.ts", windows],
  ["test/adapters/process/windows-spawn-speed.fixture.ts", windows],
  ["test/adapters/fs/permissions.test.ts", windows],
  ["test/adapters/l5-state/private-repair.integration.test.ts", windows],
  ["test/node-fixtures/process/spawn.fixture.ts", windows],
  ["tools/gen/write.ts", windows],
  ["src/contract/example.ts", windows],
  ["test/powershell.ts", windows],
  ["test/child-step.ts", windows],
  ["test/structure/lib/powershell.ts", windows],
  ["test/surface/help-examples.integration.test.ts", windows],
  ["tools/checks/no-comments.ts", comment],
  ["tools/git-executable.ts", comment],
  [".github/workflows/ci.yml", all],
  [".github/actions/journey-setup/action.yml", all],
  ["tools/ci/change-scope.ts", all],
  ["package.json", all],
  ["nested/bun.lock", all],
  ["cloud/package.json", all],
  ["nested/tsconfig.json", all],
  ["nested/package-lock.json", all],
  ["bunfig.toml", all],
  ["test/timings.json", all],
] as const)(
  "Windows coverage for %s",
  (path, expected) => {
    expect(windowsRisk([path], guards)).toEqual(expected);
  },
  1_000,
);

test("Windows proof flags accumulate across paths in either order", () => {
  const paths = ["tools/checks/no-comments.ts", "tools/ci/change-scope.ts"];
  expect(windowsRisk(paths, guards)).toEqual(all);
  expect(windowsRisk(paths.toReversed(), guards)).toEqual(all);
  expect(windowsRisk([], guards)).toEqual(none);
}, 1_000);

test("docs changes do not hide a new top-level input", () => {
  expect(
    windowsRisk(["docs/ci.md", "new-platform/windows-spawn.ts"], guards),
  ).toEqual(windows);
}, 1_000);
