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
  /(?:^|\/)(?:package\.json|\.npmrc|bunfig\.toml|tsconfig[^/]*\.json|[^/]+\.lockb?|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml)$/;

const windowsPaths = [
  "src/adapters/fs",
  "src/adapters/process",
  "src/adapters/store-sqlite",
  "src/contract/example.ts",
  "src/contract/env-value.ts",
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
  "tools/release",
  "tools/git-executable.ts",
  "tools/bun-builtin.ts",
  "tools/import-v3.ts",
  "native",
  "bin",
  "migrations",
  "cloud/src/web/js.ts",
  "src/surface/help.ts",
  "src/blocks/work/entry.cts",
  "src/blocks/work/docs.json",
  "src/blocks/project/detect.ts",
  "src/ports/external-program.ts",
  "src/ports/vcs.ts",
  "test/blocks/l7-work/lane-close.integration.test.ts",
  "test/blocks/l7-work/lane-repository-fixture.ts",
  "test/blocks/l7-work/lane-start-fixture.ts",
];

const platform =
  /(?:^|[/.-])(?:windows|win32|powershell|spawn|bound-lane|process|package-manager|vcs-git|node-runtime|daemon|launcher|launch|private-files)(?:[/.-]|$)/;
const storage =
  /(?:^|[/.-])(?:sqlite|stores?|storage|state|migrations?|migrate|backup|restore|memory|streams?|outbox|wal|checkpoint|replica|journal|sync|portable|v3-import|v3-export)(?:[/.-]|$)/;
const security =
  /(?:^|[/.-])(?:trust|e2ee|device|mesh|identity|credentials?|tokens?|login|secrets?|tool-guard|oidc|agent-config|hooks?|auth|authorization|oauth|clerk|kms|key-wrap|dek|seal|reseal|authority|pairing|session|redact|grant|crypto|encryption|signing)(?:[/.-]|$)/;
const cloudStorage =
  /^(?:cloud\/src|test\/cloud)\/(?:command-rate-limit|dump|evidence-receipts|feedback-bucket|format-guard|issue-index|issue-receipts|lane-approval|project|serve-approvals|serve-bridge|v3-approvals|v3-hold|v3-maintenance|v3-promote|v3-publisher)\./;
const runtime =
  /^(?:src|test)\/(?:blocks\/(?:accounts|agent|check)|core\/runtime|serve)(?:\/|$)/;
const assembly =
  /^(?:src|test)\/assembly\/(?:artifact|block-dev|block-new|block-reconcile|capture|install-native|cloud|command|context-resources|doc-coverage|docs|doctor|engine|grant|index|mcp|merge-outcome|providers|recheck|remote|reports?|resolve-outside|serve|skills|tool|work-map-read)(?:[/.-]|$)/;

function namedRisk(path: string): boolean {
  if (!/^(?:src|cloud|test|tools)\//.test(path)) return false;
  return (
    platform.test(path) ||
    storage.test(path) ||
    cloudStorage.test(path) ||
    security.test(path) ||
    runtime.test(path) ||
    assembly.test(path)
  );
}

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
  const commentGuard =
    shared || paths.some((path) => includesPath(commentGuardPaths, path));
  return {
    windows:
      commentGuard ||
      paths.some((path) => includesPath(windowsPaths, path) || namedRisk(path)),
    comment_guard: commentGuard,
  };
}
