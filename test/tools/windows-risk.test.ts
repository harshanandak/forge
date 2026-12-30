import { expect, test } from "bun:test";
import { windowsRisk } from "../../tools/ci/windows-risk.ts";

const guards = ["tools/checks", "tools/git-executable.ts", "package.json"];
const none = { windows: false, comment_guard: false };
const windows = { ...none, windows: true };
const comment = { ...windows, comment_guard: true };
const all = { ...windows, comment_guard: true };

test.each([
  ["src/index.ts", none],
  ["src/assembly/owner-policy.ts", windows],
  ["test/surface/owner-policy.test.ts", windows],
  ["test/tools/lane-run-claude.integration.test.ts", windows],
  ["tools/lane-run.ts", windows],
  ["tools/run-command.ts", windows],
  ["tools/lane.ts", windows],
  ["tools/cloud-to-local-delta.ts", windows],
  ["templates/delivery/harness/guard-rules.mjs", windows],
  ["src/core/team-policy/index.ts", windows],
  ["src/assembly/board/serve.ts", windows],
  ["cloud/src/mirror/index.ts", windows],
  ["team/identity.ts", windows],
  ["team/migrations.ts", windows],
  ["field-reports/migrations/001.sql", windows],
  ["cloud/src/v3-binding.ts", windows],
  ["src/contract/scope-binding.ts", windows],

  ["src/assembly/index.ts", none],
  ["src/assembly/report-batch.ts", none],
  ["src/assembly/doc-coverage.ts", none],
  ["src/blocks/check/host.ts", none],
  ["test/assembly/live-sync.integration.test.ts", none],
  ["test/core/trust/login.test.ts", none],
  ["src/adapters/process/README.md", none],
  ["src/assembly/engine.md", none],
  ["src/blocks/check/docs.json", none],
  ["src/assembly/remote-connect.ts", windows],
  ["src/assembly/serve/commands.ts", windows],
  ["src/assembly/engine.ts", windows],
  ["src/assembly/artifact-transfer/fetch.ts", windows],
  ["test/adapters/store-sqlite/memory-fts.test.ts", windows],
  ["src/assembly/approval.ts", windows],
  ["cloud/src/web/home-view.ts", none],
  ["src/assembly/home-issues.ts", none],
  ["cloud/src/issue-commands.ts", none],
  ["src/blocks/work/README.md", none],
  ["tools/release/launcher.ts", windows],
  ["tools/import-v3.ts", windows],
  ["src/adapters/vcs-git/index.ts", windows],
  ["src/core/state/migrations.ts", windows],
  ["cloud/src/state-commit.ts", windows],
  ["src/blocks/memory/index.cts", windows],
  ["src/assembly/remote-migrate.ts", windows],
  ["src/core/trust/index.ts", windows],
  ["cloud/src/adapters/workers-oauth/index.ts", windows],
  ["test/adapters/package-manager/package-manager.test.ts", windows],
  ["docs/src/adapters/process/help.md", none],
  ["new-platform/windows-spawn.ts", none],
  ["new-root-input.txt", none],
  ["src/adapters/processors/index.ts", none],
  ["tools/ci-archive/check.ts", none],
  ["tools/checks-extra/no-comments.ts", none],
  ["tools/git-executable.ts.old", none],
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
  ["packages/cloud/package.json.bak", none],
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

test("docs changes do not hide a Windows process change", () => {
  expect(
    windowsRisk(
      ["docs/ci.md", "src/adapters/process/windows-spawn.ts"],
      guards,
    ),
  ).toEqual(windows);
}, 1_000);
