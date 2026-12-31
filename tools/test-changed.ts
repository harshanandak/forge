import { comparisonBase } from "./checks/comparison-base.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { gitExecutable } from "./git-executable.ts";

function changedBase(): string {
  const executable = gitExecutable();
  const git = (...args: string[]) =>
    execFileSync(executable, args, {
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
    }).trim();
  if (
    git("rev-parse", "--is-shallow-repository") !== "false" ||
    git("rev-parse", "--show-prefix") !== "" ||
    !statSync(git("rev-parse", "--git-path", "index"), {
      throwIfNoEntry: false,
    })?.isFile()
  )
    throw new Error(
      "test:changed requires a complete checkout at the repository root",
    );
  const ref = comparisonBase();
  const upstream = git("show-ref", "--verify", "--hash", ref);
  const base = git("merge-base", "--all", "HEAD", upstream);
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base))
    throw new Error(`test:changed requires a unique merge base with ${ref}`);
  return base;
}

export function changedTestGroups(base: string) {
  const options = ["--timeout", "30000", `--changed=${base}`];
  return [
    [
      "test",
      "--parallel",
      ...options,
      "--path-ignore-patterns",
      "**/{packed,debug-packed,private-files,help-examples,windows-spawn-speed,scaffold,vcs-git,shared-store,lane,cli-speed,team-boundary,protect,schema,orientation-speed}.integration.test.ts",
    ],
    [
      "test",
      ...options,
      "test/assembly/agent-config/orientation-speed.integration.test.ts",
      "test/adapters/l5-state/private-files.integration.test.ts",
      "test/surface/help-examples.integration.test.ts",
      "test/adapters/process/windows-spawn-speed.integration.test.ts",
      "test/adapters/vcs-git/vcs-git.integration.test.ts",
      "test/assembly/shared-store/shared-store.integration.test.ts",
      "test/tools/lane.integration.test.ts",
      "test/tools/cli-speed.integration.test.ts",
      "test/structure/team-boundary.integration.test.ts",
    ],
  ] as const;
}

if (import.meta.main) {
  for (const args of changedTestGroups(changedBase())) {
    const result = spawnSync(
      process.execPath,
      [...args, ...process.argv.slice(2)],
      {
        stdio: "inherit",
        windowsHide: true,
      },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
}
