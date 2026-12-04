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

export function isSubsystemIndependentDoc(path: string): boolean {
  return (
    (documentation.has(path) || /^docs\/.+\.md$/.test(path)) &&
    !subsystemName.test(path)
  );
}

export function subsystemScope(paths: readonly string[] | null) {
  const selected = !paths?.length || !paths.every(isSubsystemIndependentDoc);
  return { cloud: selected, hub: selected, team: selected };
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
