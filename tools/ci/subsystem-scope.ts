import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { isSharedCiInput } from "./windows-risk.ts";

const roots = {
  cloud: [
    "cloud",
    "test/cloud",
    "test/adapters/clerk",
    "test/adapters/workers-oauth",
  ],
  hub: ["hub"],
  team: [
    "team",
    "test/team",
    "test/integration/team-build.integration.test.ts",
  ],
} as const;

const inputs = {
  cloud: [
    "schemas/tracker.json",
    "src/adapters/config-yaml",
    "src/adapters/fs",
    "src/adapters/http",
    "src/adapters/oidc",
    "src/adapters/process",
    "src/adapters/runner-output",
    "src/adapters/store-sqlite",
    "src/adapters/vcs-git",
    "src/assembly",
    "src/blocks/check",
    "src/blocks/cloud",
    "src/blocks/memory/schemas",
    "src/blocks/work",
    "src/contract",
    "src/core",
    "src/generated",
    "src/ports",
    "src/surface",
    "test/structure/team-boundary.integration.test.ts",
    "tools/import-current.ts",
    "tools/import-current-state.ts",
    "tools/practice-compare.ts",
  ],
  hub: [
    "src/adapters/board-http",
    "src/blocks/board",
    "src/contract/naming.ts",
  ],
  team: ["src/ports/identity.ts", "src/ports/identity-mint.ts"],
} as const;

const under = (path: string, root: string) =>
  path === root || path.startsWith(root + "/");

export function subsystemScope(paths: readonly string[] | null) {
  const shared =
    paths === null ||
    paths.some((path) => isSharedCiInput(path) || under(path, "tools/gen"));
  const selected = (name: keyof typeof roots) =>
    shared ||
    paths.some((path) =>
      [...roots[name], ...inputs[name]].some((root) => under(path, root)),
    );
  const cloud = selected("cloud");
  const hub = selected("hub");
  return { cloud, hub, team: selected("team") };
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
  const project = join(process.cwd(), `.ci-typecheck-${process.pid}.json`);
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
    if (scopedCheck) {
      await Bun.write(
        project,
        JSON.stringify({ extends: "./tsconfig.json", exclude }),
      );
    }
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
