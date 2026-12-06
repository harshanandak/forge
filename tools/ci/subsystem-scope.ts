import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";

const teamBuildTest = "test/integration/team-build.integration.test.ts";
const roots = {
  cloud: [
    "cloud",
    "test/cloud",
    "test/adapters/clerk",
    "test/adapters/workers-oauth",
  ],
  hub: ["hub"],
  team: ["team", "test/team", teamBuildTest],
} as const;

const documentation = new Set([
  "AGENTS.md",
  "CODING_STANDARDS.md",
  "migrations/README.md",
]);
const subsystemName = /(?:^|[./ _-])(?:cloud|hub|team)(?:$|[./ _-])/i;

function isSubsystemIndependentDoc(path: string): boolean {
  return (
    (documentation.has(path) || /^docs\/.+\.md$/.test(path)) &&
    !subsystemName.test(path)
  );
}

const sharedInfra = [
  "package.json",
  "bun.lock",
  "tools/ci/",
  ".github/workflows/",
  ".github/actions/",
] as const;

const cloudSpecific = [
  "cloud/",
  "test/cloud/",
  "test/adapters/clerk/",
  "test/adapters/workers-oauth/",
  "schemas/",
  "tools/gen/",
  "src/blocks/",
  "src/contract/",
  "src/core/",
  "src/generated/",
  "src/ports/",
  "src/surface/",
  "src/assembly/oidc.ts",
  "src/adapters/oidc/",
  "tools/import-current.ts",
  "tools/import-current-state.ts",
  "tools/lane-control.ts",
] as const;

const hubSpecific = ["hub/"] as const;

const teamSpecific = [
  "team/",
  "test/team/",
  teamBuildTest,
  "src/ports/identity.ts",
  "test/contract/lib/identity-verifier.ts",
] as const;

const boardPrefixes = ["src/assembly/board/", "test/assembly/board/"] as const;

function matchesPrefix(path: string, prefix: string): boolean {
  return prefix.endsWith("/") ? path.startsWith(prefix) : path === prefix;
}

function matchesAny(path: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => matchesPrefix(path, prefix));
}

const cloudPrefixes: readonly string[] = [...cloudSpecific, ...sharedInfra];
const hubPrefixes: readonly string[] = [...hubSpecific, ...sharedInfra];
const teamPrefixes: readonly string[] = [...teamSpecific, ...sharedInfra];

export function subsystemScope(paths: readonly string[] | null) {
  if (!paths?.length) return { cloud: true, hub: true, team: true };
  const relevant = paths.filter((path) => !isSubsystemIndependentDoc(path));
  if (!relevant.length) return { cloud: false, hub: false, team: false };
  const cloud = relevant.some((path) => matchesAny(path, cloudPrefixes));
  const hub = relevant.some((path) => matchesAny(path, hubPrefixes));
  const team = relevant.some((path) => matchesAny(path, teamPrefixes));
  if (cloud || hub || team) return { cloud, hub, team };
  const recognized = relevant.every(
    (path) =>
      matchesAny(path, cloudPrefixes) ||
      matchesAny(path, hubPrefixes) ||
      matchesAny(path, teamPrefixes) ||
      matchesAny(path, boardPrefixes),
  );
  if (recognized) return { cloud: false, hub: false, team: false };
  return { cloud: true, hub: true, team: true };
}

export function inactiveSubsystemRoots(env: NodeJS.ProcessEnv) {
  return [
    ...(env.CI_CLOUD === "false" ? roots.cloud : []),
    ...(env.CI_HUB === "false" ? roots.hub : []),
    ...(env.CI_TEAM === "false" ? roots.team : []),
  ];
}

if (import.meta.main) {
  const exclude = inactiveSubsystemRoots(process.env);
  const command = process.argv[2] === "lint" ? "lint" : "check";
  const project = `.ci-typecheck-${process.pid}.json`;
  const scopedCheck = command === "check" && exclude.length > 0;
  const options =
    command === "lint"
      ? exclude.map(
          (path) =>
            `--ignore-pattern=${path.endsWith(".ts") ? path : path + "/**"}`,
        )
      : scopedCheck
        ? ["--project", project]
        : [];
  try {
    if (scopedCheck)
      await Bun.write(
        project,
        JSON.stringify({ extends: "./tsconfig.json", exclude }),
      );
    const result = spawnSync(process.execPath, ["run", command, ...options], {
      stdio: "inherit",
      windowsHide: true,
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    if (scopedCheck) rmSync(project, { force: true });
  }
}
