const sharedInputs = [
  ".forge/config.yaml",
  ".github/actions",
  ".github/workflows",
  "test/timings.json",
  "tools/build-assets.ts",
  "tools/ci",
  "tools/pack-smoke",
];

const packageInputs =
  /(?:^|\/)(?:package\.json|bun\.lockb?|bunfig\.toml|npm-shrinkwrap\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|tsconfig(?:\.[^/]+)?\.json)$/;

const linuxOnlyFiles = new Set([
  "AGENTS.md",
  "CODE_OF_CONDUCT.md",
  "CODING_STANDARDS.md",
  "CONTRIBUTING.md",
  "CREDITS",
  "LICENSE",
  "README.md",
  "SECURITY.md",
  "migrations/README.md",
  "src/index.ts",
  "src/version.ts",
]);

const linuxOnlyDirectories = [
  "docs",
  "schemas",
  "src/blocks/memory",
  "src/blocks/store",
  "src/contract",
  "src/core/catalog",
  "src/core/config",
  "src/core/trust",
  "test/contract",
  "test/version",
];

const windowsPaths = [
  "src/adapters/fs",
  "src/adapters/process",
  "src/adapters/store-sqlite",
  "src/contract/example.ts",
  "src/ports/private-files.ts",
  "src/ports/process.ts",
  "test/adapters/fs",
  "test/adapters/l5-state",
  "test/adapters/process",
  "test/child-step.test.ts",
  "test/child-step.ts",
  "test/node-fixtures/async-handlers/windows-footprint.mjs",
  "test/node-fixtures/process",
  "test/node-fixtures/tools/gen-write-race.ts",
  "test/powershell.ts",
  "test/structure/lib/powershell.ts",
  "test/structure/powershell-spawn.integration.test.ts",
  "test/surface/help-examples.integration.test.ts",
  "tools/gen",
];

const aclPaths = [
  "hub/bin/windows-security-helper.mjs",
  "hub/src/adapters/windows-security.ts",
  "hub/src/contract/windows-security.ts",
  "hub/test/koffi-deadline.fixture.ts",
  "hub/test/koffi-load.fixture.ts",
  "hub/test/koffi-package.fixture.ts",
];
const aclStems =
  /^hub\/(?:(?:src|test)\/core\/(?:protect|windows-security)|test\/installed-protect)[.-]/;

const includesPath = (paths: readonly string[], candidate: string): boolean =>
  paths.some((path) => candidate === path || candidate.startsWith(path + "/"));

export function isSharedCiInput(path: string): boolean {
  return includesPath(sharedInputs, path) || packageInputs.test(path);
}

export function windowsRisk(
  paths: readonly string[],
  commentGuardPaths: readonly string[],
) {
  const shared = paths.some(isSharedCiInput);
  const acl =
    shared ||
    paths.some((path) => includesPath(aclPaths, path) || aclStems.test(path));
  const commentGuard =
    shared || paths.some((path) => includesPath(commentGuardPaths, path));
  return {
    windows:
      acl ||
      commentGuard ||
      paths.some(
        (path) =>
          includesPath(windowsPaths, path) ||
          (!linuxOnlyFiles.has(path) &&
            !includesPath(linuxOnlyDirectories, path)),
      ),
    windows_acl: acl,
    comment_guard: commentGuard,
  };
}
