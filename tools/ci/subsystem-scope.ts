import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import type { DependencyInventory } from "./affected-dependencies.ts";
import { isSharedCiInput } from "./windows-risk.ts";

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

const all = { cloud: true, hub: true, team: true };
const none = { cloud: false, hub: false, team: false };
const subsystems = Object.keys(roots) as (keyof typeof roots)[];
const coreSource = /^src\/.+\.(?:[cm][jt]s|[jt]sx?)$/;
const testFixture = /^(?:test|hub\/test)\//;
const globalInput =
  /^(?:schemas|tools\/gen|src\/generated)\/|(?:^|\/)tsconfig[^/]*$/;

function under(path: string, directories: readonly string[]): boolean {
  return directories.some((dir) => path === dir || path.startsWith(dir + "/"));
}

export function needsSubsystemGraph(paths: readonly string[] | null) {
  return (
    !!paths?.length &&
    !paths.every(isSubsystemIndependentDoc) &&
    !paths.some((path) => isSharedCiInput(path) || globalInput.test(path))
  );
}

export function subsystemScope(
  paths: readonly string[] | null,
  graphs: readonly DependencyInventory[] = [],
) {
  if (paths?.length && paths.every(isSubsystemIndependentDoc)) return none;
  if (!paths || !needsSubsystemGraph(paths) || !graphs.length) return all;

  const selected = { ...none };
  const reach = (paths: readonly string[]) =>
    subsystems.filter((name) => paths.some((path) => under(path, roots[name])));
  for (const graph of graphs) {
    for (const { file, reason } of graph.uncertainties) {
      if (
        file === "." ||
        paths.includes(file) ||
        (reason.endsWith("-config") && !file.includes("/"))
      )
        return all;
      const consumers = [file, ...graph.consumersOf([file]).consumers];
      const relevant =
        reason === "nonliteral-module" && testFixture.test(file)
          ? consumers.filter((path) => !testFixture.test(path))
          : consumers;
      if (reach(relevant).length) return all;
    }
  }
  for (const path of paths) {
    if (isSubsystemIndependentDoc(path)) continue;
    const observations = graphs.map((graph) => graph.consumersOf([path]));
    if (observations.every(({ unknownPaths }) => unknownPaths.length))
      return all;
    const affected = reach([
      path,
      ...observations.flatMap(({ consumers }) => consumers),
    ]);
    if (!affected.length && !coreSource.test(path)) return all;
    for (const name of affected) selected[name] = true;
  }
  return selected;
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
