import { execFileSync } from "node:child_process";
import { gitExecutable } from "../git-executable.ts";
import { windowsRisk } from "./windows-risk.ts";

export type Scope = "docs" | "full";

export function scopeOf(paths: readonly string[]): Scope {
  return paths.length > 0 &&
    paths.every(
      (path) =>
        path !== "docs/writing-a-block.md" &&
        (/^docs\/.+/.test(path) ||
          path === "AGENTS.md" ||
          path === "CODING_STANDARDS.md" ||
          path === "migrations/README.md"),
    )
    ? "docs"
    : "full";
}

export function changedPaths(
  base: string,
  head: string,
  cwd: string,
): string[] {
  const git = gitExecutable();
  const mergeBase = execFileSync(git, ["merge-base", base, head], {
    shell: false,
    cwd,
    encoding: "utf8",
    timeout: 30_000,
  }).trim();
  return execFileSync(
    git,
    ["diff", "--no-renames", "--name-only", "-z", mergeBase, head],
    {
      shell: false,
      cwd,
      encoding: "utf8",
      timeout: 30_000,
    },
  )
    .split("\0")
    .filter((path) => path !== "");
}

export function classifyChange(
  { EVENT, BASE_SHA, HEAD_SHA, COMMENT_GUARD_PATHS }: NodeJS.ProcessEnv,
  readPaths: (base: string, head: string) => readonly string[],
) {
  if (EVENT === "push" || EVENT === "schedule")
    return {
      scope: "full",
      windows: true,
      windows_acl: true,
      comment_guard: true,
    };
  if (EVENT !== "pull_request" && EVENT !== "merge_group")
    throw new Error("Changes requires a supported CI event");

  const sha = /^[a-f0-9]{40}$/;
  const guardPaths =
    COMMENT_GUARD_PATHS?.trim().split(/\s+/).filter(Boolean) ?? [];
  if (
    !BASE_SHA ||
    !sha.test(BASE_SHA) ||
    !HEAD_SHA ||
    !sha.test(HEAD_SHA) ||
    guardPaths.length === 0
  )
    throw new Error(
      "PR and merge-group changes require valid BASE_SHA, HEAD_SHA and COMMENT_GUARD_PATHS",
    );
  const paths = readPaths(BASE_SHA, HEAD_SHA);
  return {
    scope: EVENT === "pull_request" ? scopeOf(paths) : "full",
    ...windowsRisk(paths, guardPaths),
  };
}

if (import.meta.main) {
  const result = classifyChange(process.env, (base, head) =>
    changedPaths(base, head, process.cwd()),
  );
  for (const [key, value] of Object.entries(result))
    console.log(`${key}=${value}`);
}
