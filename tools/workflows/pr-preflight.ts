import { comparisonBase } from "../checks/comparison-base.ts";
import { runCommand } from "../run-command.ts";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { bunRevision } from "../bun-builtin.ts";
import lintVersion from "../bun-lint-version.json" with { type: "json" };
import { errorRetryTest, repositoryRoot, sourceScans } from "./source-scans.ts";

const USAGE =
  "usage: bun tools/workflows/pr-preflight.ts [--affected | --all | --filter <pattern>]";

export type Step = { name: string; args: string[]; requiresPass?: boolean };

export function preflightSteps(
  argv: readonly string[],
  revision: string | undefined,
): Step[] {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      affected: { type: "boolean" },
      all: { type: "boolean" },
      filter: { type: "string" },
    },
  });
  if (Object.keys(values).length > 1)
    throw new Error("choose only one of --affected, --all or --filter");
  if (values.filter === "") throw new Error("--filter needs a pattern");
  const pinned =
    revision === lintVersion.revision
      ? []
      : ["x", `bun@${lintVersion.package}`];
  const steps: Step[] = [
    { name: "typecheck", args: ["run", "check"] },
    { name: "lint", args: [...pinned, "run", "lint"] },
    { name: "format", args: [...pinned, "run", "fmt", "--check"] },
  ];
  if (values.all) {
    steps.push({
      name: "all tests",
      args: ["run", "test"],
      requiresPass: true,
    });
  } else if (values.filter !== undefined) {
    steps.push(
      { name: "error codes", args: ["test", errorRetryTest] },
      { name: "build", args: ["run", "build"], requiresPass: true },
      {
        name: "filtered tests",
        args: ["test", "--timeout", "30000", values.filter],
        requiresPass: true,
      },
    );
  } else {
    const scans = sourceScans();
    steps.push(
      { name: "build", args: ["run", "build"] },
      {
        name: "source scans",
        args: ["test", "--timeout", "30000", ...scans],
      },
    );
    if (values.affected)
      steps.push({
        name: "affected tests",
        args: [
          "run",
          "test:changed",
          ...scans.flatMap((path) => ["--path-ignore-patterns", path]),
        ],
        requiresPass: true,
      });
  }
  return steps;
}

export function runSteps(
  steps: readonly Step[],
  run: (step: Step, cwd: string) => number | null,
  write: (line: string) => void,
): number {
  let result = 0;
  for (const step of steps) {
    if (result !== 0 && step.requiresPass) {
      write(`preflight INCOMPLETE: ${step.name} did not run`);
      continue;
    }
    write(`preflight: ${step.name}`);
    const status = run(step, repositoryRoot);
    if (status === 0) continue;
    const code = status === null || status === 2 ? 2 : 1;
    write(
      `preflight ${code === 2 ? "INCOMPLETE" : "FAIL"}: ${step.name}; do not push`,
    );
    if (result !== 1) result = code;
  }
  if (result === 0) write("preflight PASS");
  return result;
}

const TARGET_REPO = "harshanandak/forge";
const TARGET_BRANCHES = new Set(["main", "dev"]);

function githubRepo(url: string): string | undefined {
  return /^(?:https:\/\/github\.com\/|ssh:\/\/git@(?:ssh\.)?github\.com(?::\d+)?\/|git@(?:ssh\.)?github\.com:)([^/]+\/[^/]+?)(?:\.git)?\/?$/i
    .exec(url)?.[1]
    ?.toLowerCase();
}

export function targetRemote(cwd: string, repo = TARGET_REPO): string {
  const options = {
    cwd,
    encoding: "utf8",
    timeout: 30000,
    windowsHide: true,
  } as const;
  const listed = runCommand("git", ["remote"], options);
  if (listed.status !== 0)
    throw new Error(
      `Cannot list remotes for ${repo}. Add a remote pointing to ${repo} and fetch its base branch.`,
    );
  const want = repo.toLowerCase();
  const matches = listed.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((name) => {
      const url = runCommand("git", ["remote", "get-url", "--", name], options);
      return url.status === 0 && githubRepo(url.stdout.trim()) === want;
    });
  if (matches.length === 0)
    throw new Error(
      `No remote points to ${repo}. Add a remote for ${repo} and fetch its base branch, or set GITHUB_BASE_REF and GITHUB_BASE_REMOTE by hand.`,
    );
  if (matches.length > 1)
    throw new Error(
      `Multiple remotes point to ${repo} (${matches.join(", ")}). Set GITHUB_BASE_REMOTE to the one to compare against.`,
    );
  return matches[0]!;
}

function preflightBranch() {
  const options = {
    cwd: repositoryRoot,
    encoding: "utf8",
    timeout: 30000,
    windowsHide: true,
  } as const;
  const head = runCommand("git", ["branch", "--show-current"], options);
  if (head.status !== 0 || !head.stdout.trim())
    throw new Error("Cannot identify preflight branch");
  const local = head.stdout.trim();
  const args = upstreamArgs(local);
  const upstream = runCommand("git", args, options);
  if (upstream.status !== 0) throw new Error("Cannot read upstream branch");
  const [pushTarget, pushRef, upstreamTarget, upstreamRef] = upstream.stdout
    .trimEnd()
    .split("\0");
  const remote = pushTarget || upstreamTarget || "origin";
  const git = (...args: string[]) => runCommand("git", args, options);
  const url = git("remote", "get-url", "--push", "--", remote);
  const pushPrefix = "refs/remotes/" + (pushTarget || remote) + "/";
  const upstreamPrefix = "refs/remotes/" + (upstreamTarget || remote) + "/";
  const pushed = pushRef?.startsWith(pushPrefix)
    ? pushRef.slice(pushPrefix.length)
    : "";
  const tracked = upstreamRef?.startsWith(upstreamPrefix)
    ? upstreamRef.slice(upstreamPrefix.length)
    : "";
  const tip = git("symbolic-ref", "-q", upstreamPrefix + "HEAD").stdout.trim();
  const defaultBranch = tip.startsWith(upstreamPrefix)
    ? tip.slice(upstreamPrefix.length)
    : "main";
  const query = pullRequestArgs(
    local,
    pushHead(local, pushed, tracked, defaultBranch),
  );
  const prs = runCommand("gh", query, options);
  if (prs.status !== 0)
    throw new Error("Cannot read pull requests for preflight");
  return pullRequestBase(
    JSON.parse(prs.stdout),
    url.status === 0 ? url.stdout.trim() : "",
  );
}

export function upstreamArgs(local: string) {
  return [
    "branch",
    "--format=%(push:remotename)%00%(push)%00%(upstream:remotename)%00%(upstream)",
    "--list",
    "--",
    local,
  ];
}

export function pushHead(
  local: string,
  pushed: string,
  tracked = "",
  defaultBranch = "main",
) {
  if (pushed) return pushed;
  if (tracked && !TARGET_BRANCHES.has(tracked) && tracked !== defaultBranch)
    return tracked;
  return local;
}

export function pullRequestArgs(local: string, pushed: string) {
  return [
    "pr",
    "list",
    "--repo",
    TARGET_REPO,
    "--state",
    "open",
    "--head",
    pushed || local,
    "--json",
    "baseRefName,headRepositoryOwner,headRepository",
    "--limit",
    "2147483647",
  ];
}

type Pull = {
  headRepositoryOwner?: { login?: string };
  headRepository?: { name?: string };
  baseRefName?: unknown;
};

export function pullRequestBase(response: unknown, url: string) {
  if (!Array.isArray(response))
    throw new Error("Invalid pull request response");
  const repo = githubRepo(url);
  const bases = new Set<unknown>();
  const ambiguous =
    "Cannot identify pull request base. Set GITHUB_BASE_REF by hand";
  if (!repo) throw new Error(ambiguous);
  for (const row of response as Pull[]) {
    const owner = row?.headRepositoryOwner?.login;
    const name = row?.headRepository?.name;
    if (!owner || !name) throw new Error(ambiguous);
    if ((owner + "/" + name).toLowerCase() === repo) bases.add(row.baseRefName);
  }
  if (bases.size > 1) throw new Error(ambiguous);
  return bases.size ? [...bases][0] : "main";
}

if (import.meta.main) {
  let steps: Step[];
  let base: string;
  let baseRemote: string;
  try {
    steps = preflightSteps(
      process.argv.slice(2),
      bunRevision(process.execPath),
    );
    baseRemote = process.env.GITHUB_BASE_REMOTE ?? targetRemote(repositoryRoot);
    base = comparisonBase({
      cwd: repositoryRoot,
      env: { ...process.env, GITHUB_BASE_REMOTE: baseRemote },
      apiBranch: preflightBranch,
    });
  } catch (error) {
    console.error(`${String(error)}\n${USAGE}`);
    process.exit(2);
  }
  const baseRef = base.slice(`refs/remotes/${baseRemote}/`.length);
  process.exit(
    runSteps(
      steps,
      (step, cwd) =>
        spawnSync(process.execPath, step.args, {
          cwd,
          env: {
            ...process.env,
            GITHUB_BASE_REF: baseRef,
            GITHUB_BASE_REMOTE: baseRemote,
          },
          stdio: "inherit",
          windowsHide: true,
        }).status,
      (line) => console.log(line),
    ),
  );
}
