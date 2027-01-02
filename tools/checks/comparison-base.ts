import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { gitExecutable } from "../git-executable.ts";

type Options = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  explicit?: string | undefined;
  apiBranch?: () => unknown;
};

function eventBranch(
  env: NodeJS.ProcessEnv,
  apiBranch?: () => unknown,
): unknown {
  const queue = env.GITHUB_EVENT_NAME === "merge_group";
  if (!queue && env.GITHUB_BASE_REF) return env.GITHUB_BASE_REF;
  const pullRequest =
    env.GITHUB_EVENT_NAME?.startsWith("pull_request") ||
    env.GITHUB_REF?.startsWith("refs/pull/") ||
    env.GITHUB_HEAD_REF;
  if (!queue && !pullRequest && !env.GITHUB_EVENT_PATH)
    return !env.GITHUB_EVENT_NAME && apiBranch ? apiBranch() : "main";
  try {
    const event = JSON.parse(
      readFileSync(env.GITHUB_EVENT_PATH ?? "", "utf8"),
    ) as {
      merge_group?: { base_ref?: unknown };
      pull_request?: { base?: { ref?: unknown } };
    };
    if (queue || "merge_group" in event) {
      const ref = event.merge_group?.base_ref;
      return typeof ref === "string" && ref.startsWith("refs/heads/")
        ? ref.slice("refs/heads/".length)
        : undefined;
    }
    if (!pullRequest && !("pull_request" in event)) return "main";
    return event.pull_request?.base?.ref;
  } catch {
    throw new Error("Cannot read pull request base from GitHub event");
  }
}

export function comparisonBase({
  cwd = process.cwd(),
  env = process.env,
  explicit,
  apiBranch,
}: Options = {}): string {
  const git = (...args: string[]) =>
    spawnSync(gitExecutable(), args, {
      cwd,
      timeout: 10000,
      windowsHide: true,
      stdio: "ignore",
    }).status === 0;
  if (explicit !== undefined) {
    if (
      !explicit ||
      explicit.includes("\0") ||
      !git("rev-parse", "--verify", "--end-of-options", explicit + "^{commit}")
    )
      throw new Error("Cannot resolve explicit comparison base");
    return explicit;
  }
  const branch = eventBranch(env, apiBranch);
  if (
    typeof branch !== "string" ||
    !branch ||
    branch === "HEAD" ||
    branch.startsWith("-") ||
    branch.includes("\0") ||
    !git("check-ref-format", "refs/heads/" + branch)
  )
    throw new Error("Missing or invalid pull request base branch");
  const remote = env.GITHUB_BASE_REMOTE ?? "origin";
  if (
    !remote ||
    remote.startsWith("-") ||
    remote.includes("/") ||
    remote.includes("\0") ||
    !git("check-ref-format", "refs/remotes/" + remote + "/" + branch)
  )
    throw new Error("Missing or invalid comparison base remote");
  const ref = "refs/remotes/" + remote + "/" + branch;
  if (!git("show-ref", "--verify", "--quiet", ref))
    throw new Error(`Fetch ${remote}/${branch} before comparing changes`);
  if (git("symbolic-ref", "-q", ref))
    throw new Error("Symbolic comparison base");
  return ref;
}
