import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";

const teamBuildTest = "test/integration/team-build.integration.test.ts";
const roots = {
  cloud: [
    "cloud",
    "test/cloud",
    "test/adapters/clerk",
    "test/adapters/workers-oauth",
    "test/parity",
  ],
  team: ["team", "test/team", teamBuildTest],
} as const;

const documentation = new Set([
  "AGENTS.md",
  "CODING_STANDARDS.md",
  "migrations/README.md",
]);
const subsystemName = /(?:^|[./ _-])(?:cloud|team)(?:$|[./ _-])/i;

function isSubsystemIndependentDoc(path: string): boolean {
  return (
    (documentation.has(path) || /^docs\/.+\.md$/.test(path)) &&
    !subsystemName.test(path)
  );
}

const sharedInfra = [
  "package.json",
  "bun.lock",
  "test/contract/lib/identity-verifier.ts",
  "tools/ci/",
  ".github/workflows/",
  ".github/actions/",
] as const;

const cloudSpecific = [
  "cloud/",
  "test/cloud/",
  "test/adapters/clerk/",
  "test/adapters/workers-oauth/",
  "test/parity/",
  "schemas/",
  "tools/gen/",
  "blocks/",
  "src/blocks/",
  "src/contract/",
  "src/core/",
  "src/generated/",
  "src/ports/",
  "src/surface/",
  "src/assembly/board/",
  "src/assembly/oidc.ts",
  "src/adapters/oidc/",
  "tools/import-source.ts",
  "tools/lane-control.ts",
] as const;

const teamSpecific = [
  "team/",
  "test/team/",
  teamBuildTest,
  "src/ports/identity.ts",
  "src/ports/identity-mint.ts",
  "src/ports/agent-identity.ts",
] as const;

const boardPrefixes = ["test/assembly/board/"] as const;

function matchesPrefix(path: string, prefix: string): boolean {
  return prefix.endsWith("/") ? path.startsWith(prefix) : path === prefix;
}

function matchesAny(path: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => matchesPrefix(path, prefix));
}

const cloudPrefixes: readonly string[] = [...cloudSpecific, ...sharedInfra];
const teamPrefixes: readonly string[] = [...teamSpecific, ...sharedInfra];

export function subsystemScope(paths: readonly string[] | null) {
  if (!paths?.length) return { cloud: true, team: true };
  const relevant = paths.filter((path) => !isSubsystemIndependentDoc(path));
  if (!relevant.length) return { cloud: false, team: false };
  const recognized = relevant.every(
    (path) =>
      matchesAny(path, cloudPrefixes) ||
      matchesAny(path, teamPrefixes) ||
      matchesAny(path, boardPrefixes),
  );
  if (!recognized) return { cloud: true, team: true };
  return {
    cloud: relevant.some((path) => matchesAny(path, cloudPrefixes)),
    team: relevant.some((path) => matchesAny(path, teamPrefixes)),
  };
}

export function inactiveSubsystemRoots(env: NodeJS.ProcessEnv) {
  return [
    ...(env.CI_CLOUD === "false" ? roots.cloud : []),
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
