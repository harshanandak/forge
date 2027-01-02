import { execFileSync, spawnSync } from "node:child_process";
import { gitExecutable } from "../git-executable.ts";

const commit = /^[0-9a-f]{40}$/i;

export function greenBase(
  before: string,
  cwd: string,
  list: () => string,
): string {
  if (!commit.test(before) || /^0+$/.test(before)) return "";
  try {
    const runs = list().split(/\r?\n/);
    const git = gitExecutable();
    for (const sha of runs) {
      if (!commit.test(sha)) continue;
      const options = {
        cwd,
        encoding: "utf8",
        windowsHide: true,
        timeout: 5000,
      } as const;
      if (
        spawnSync(git, ["cat-file", "-t", sha], options).stdout?.trim() !==
        "commit"
      )
        continue;
      if (
        spawnSync(git, ["merge-base", "--is-ancestor", sha, before], options)
          .status === 0
      )
        return sha;
    }
  } catch {
    return "";
  }
  return "";
}

if (import.meta.main) {
  const verified = greenBase(process.env.BEFORE ?? "", process.cwd(), () =>
    execFileSync(
      "gh",
      [
        "api",
        `repos/${process.env.GITHUB_REPOSITORY}/actions/workflows/ci.yml/runs?branch=${process.env.GITHUB_REF_NAME === "dev" ? "dev" : "main"}&event=push&status=success&per_page=30`,
        "--jq",
        ".workflow_runs[].head_sha",
      ],
      { encoding: "utf8", timeout: 30000 },
    ),
  );
  if (verified) console.log(`verified=${verified}`);
}
