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
  const query = pullRequestArgs(local, upstream.stdout);
  const prs = runCommand("gh", query, options);
  if (prs.status !== 0)
    throw new Error("Cannot read pull requests for preflight");
  return pullRequestBase(JSON.parse(prs.stdout));
}

export function upstreamArgs(local: string) {
  return ["branch", "--format=%(upstream:remoteref)", "--list", "--", local];
}

export function pullRequestArgs(local: string, upstream: string) {
  return [
    "pr",
    "list",
    "--state",
    "open",
    "--head",
    upstream.trim().replace(/^refs\/heads\//, "") || local,
    "--json",
    "baseRefName,isCrossRepository",
    "--limit",
    "2147483647",
  ];
}

type Pull = { isCrossRepository?: unknown; baseRefName?: unknown };

export function pullRequestBase(response: unknown) {
  const all = response as Pull[];
  if (
    !Array.isArray(all) ||
    all.some((row) => typeof row?.isCrossRepository !== "boolean")
  )
    throw new Error("Invalid pull request response");
  const rows = all.filter((row) => !row.isCrossRepository);
  if (rows.length > 1)
    throw new Error("Cannot identify a unique pull request base");
  return rows.length ? rows[0]?.baseRefName : "main";
}

if (import.meta.main) {
  let steps: Step[];
  let base: string;
  try {
    steps = preflightSteps(
      process.argv.slice(2),
      bunRevision(process.execPath),
    );
    base = comparisonBase({
      cwd: repositoryRoot,
      apiBranch: preflightBranch,
    });
  } catch (error) {
    console.error(`${String(error)}\n${USAGE}`);
    process.exit(2);
  }
  process.exit(
    runSteps(
      steps,
      (step, cwd) =>
        spawnSync(process.execPath, step.args, {
          cwd,
          env: {
            ...process.env,
            GITHUB_BASE_REF: base.slice("refs/remotes/origin/".length),
          },
          stdio: "inherit",
          windowsHide: true,
        }).status,
      (line) => console.log(line),
    ),
  );
}
