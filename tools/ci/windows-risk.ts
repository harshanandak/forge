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
  "src/assembly/block-reconcile.ts",
  "src/assembly/cloud-profile.ts",
  "src/assembly/command-words.ts",
  "src/assembly/context-resources.ts",
  "src/assembly/doctor.ts",
  "src/assembly/doctor-program.ts",
  "src/assembly/engine.ts",
  "src/assembly/mcp-install.ts",
  "src/assembly/providers.ts",
  "src/assembly/remote-admin.ts",
  "src/assembly/remote-connect.ts",
  "src/assembly/report-send-request.ts",
  "src/assembly/report-suppressors.ts",
  "src/assembly/resolve-outside.ts",
  "src/assembly/skills.ts",
  "src/assembly/tool-answer.ts",
  "src/assembly/work-map-read.ts",
  "src/assembly/serve",
  "src/serve/registry.ts",
  "src/serve/server.ts",
  "src/core/runtime/external.ts",
  "src/blocks/accounts/entry.cts",
  "src/blocks/agent/entry.cts",
  "src/blocks/check/entry.cts",
  "test/adapters/store-sqlite",
  "test/adapters/package-manager",
  "test/adapters/vcs-git",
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
  /(?:^|[/.-])(?:approvals?|trust|e2ee|device|mesh|identity|credentials?|tokens?|login|secrets?|tool-guard|oidc|agent-config|hooks?|auth|authorization|oauth|clerk|kms|key-wrap|dek|seal|reseal|authority|pairing|session|redact|grant|crypto|encryption|signing)(?:[/.-]|$)/;
const cloudStorage =
  /^cloud\/src\/(?:command-rate-limit|dump|evidence-receipts|feedback-bucket|format-guard|issue-index|issue-receipts|lane-approval|project|serve-approvals|serve-bridge|v3-approvals|v3-hold|v3-maintenance|v3-promote|v3-publisher)\./;
function namedRisk(path: string): boolean {
  if (!/^(?:src|cloud|test|tools)\//.test(path)) return false;
  if (platform.test(path)) return true;
  if (path.startsWith("test/")) return false;
  return (
    storage.test(path) ||
    cloudStorage.test(path) ||
    security.test(path) ||
    path.startsWith("src/assembly/artifact-")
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
      paths.some(
        (path) =>
          !path.endsWith(".md") &&
          (includesPath(windowsPaths, path) || namedRisk(path)),
      ),
    comment_guard: commentGuard,
  };
}
