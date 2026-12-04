import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export function assertInstalledBuildIdentity(
  installedDir: string,
  build: unknown,
  runId: string | null,
): void {
  assert.deepEqual(
    JSON.parse(readFileSync(join(installedDir, "dist/build.json"), "utf8")),
    { ...(build as object), runId },
    "installed build identity record must match the reviewed CI run",
  );
}

export function assertReviewedBuild(
  build: unknown,
  version: string,
  commit: string,
): void {
  assert.deepEqual(
    build,
    { version, commit, dirty: false },
    "installed build identity must match the reviewed clean build",
  );
}

export function probeInstalledBuildIdentity(
  node: (args: string[]) => string,
  installedDir: string,
  binTarget: string,
  expected: { version: string; commit: string; runId: string | null },
): unknown {
  const build: unknown = JSON.parse(
    node([join(installedDir, binTarget), "--version", "--json"]),
  );
  assertReviewedBuild(build, expected.version, expected.commit);
  assertInstalledBuildIdentity(installedDir, build, expected.runId);
  return build;
}
