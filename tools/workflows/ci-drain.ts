import { parseArgs } from "node:util";
import { runCommand } from "../run-command.ts";

const USAGE =
  "usage: bun tools/workflows/ci-drain.ts [--cancel-stale [--branch <name>] [--dry-run]]";
const CANCELLABLE_WORKFLOWS: readonly string[] = [
  ".github/workflows/ci.yml",
  ".github/workflows/cloud.yml",
];
const CODEX = "chatgpt-codex-connector";
const PULL_REQUEST_LIMIT = 1000;
const UNFINISHED_IN_LIFECYCLE_ORDER = [
  "requested",
  "waiting",
  "pending",
  "queued",
  "in_progress",
];

export const gateName = (base?: string) =>
  base === "dev" ? "CI Gate (dev)" : "CI Gate";
export type PullRequest = {
  baseRefName?: string;
  number: number;
  title: string;
  isDraft: boolean;
  headRefOid: string;
  statusCheckRollup: {
    name?: string;
    status?: string;
    conclusion?: string;
    startedAt?: string;
  }[];
  comments: { author: { login: string } | null; body: string }[];
  reviews: {
    author: { login: string } | null;
    commit: { oid: string } | null;
  }[];
};

export type Run = {
  id: number;
  path: string;
  status: string;
  event: string;
  head_sha: string;
  head_repository: { full_name: string } | null;
  repository: { full_name: string };
};

export function gateState(pr: PullRequest): string {
  const gates = pr.statusCheckRollup.filter(
    (check) => check.name === gateName(pr.baseRefName),
  );
  const undecided = gates.length > 0 ? gates : pr.statusCheckRollup;
  if (
    undecided.some(
      (check) => check.status !== undefined && check.status !== "COMPLETED",
    )
  )
    return "pending";
  const latest = gates
    .sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""))
    .at(-1);
  if (!latest) return "missing";
  return (latest.conclusion || "unknown").toLowerCase();
}

type CodexState = {
  code_review?: {
    commit_sha?: string | null;
    status?: string | null;
    has_unresolved_findings?: boolean | null;
  };
};

export function reviewState(pr: PullRequest): string {
  const bodies = pr.comments
    .filter((comment) => comment.author?.login === CODEX)
    .map((comment) => comment.body);
  for (const body of bodies) {
    const json = /<!-- codex-review-state:v1 (\{.*?\}) -->/.exec(body)?.[1];
    if (json === undefined) continue;
    const review = (JSON.parse(json) as CodexState).code_review;
    if (review?.commit_sha !== pr.headRefOid) continue;
    if (review.status !== "completed") return review.status ?? "unknown";
    return review.has_unresolved_findings === false ? "clean" : "findings";
  }
  const suggestions = pr.reviews.some(
    (review) =>
      review.author?.login === CODEX && review.commit?.oid === pr.headRefOid,
  );
  return suggestions ? "findings" : "none for head";
}

export function staleRuns(
  runs: readonly Run[],
  head: string,
  isDefaultBranch: boolean,
): Run[] {
  const events = isDefaultBranch ? ["push"] : ["push", "pull_request"];
  return runs.filter(
    (run) =>
      run.status !== "completed" &&
      run.head_sha !== head &&
      events.includes(run.event) &&
      CANCELLABLE_WORKFLOWS.includes(run.path) &&
      run.head_repository?.full_name === run.repository.full_name,
  );
}

export function unfinishedRuns(fetchPages: (status: string) => string): Run[] {
  const runs = new Map<number, Run>();
  for (const status of UNFINISHED_IN_LIFECYCLE_ORDER)
    for (const page of JSON.parse(fetchPages(status)) as {
      workflow_runs: Run[];
    }[])
      for (const run of page.workflow_runs) runs.set(run.id, run);
  return [...runs.values()];
}

export function command(program: "gh" | "git", args: string[]): string {
  const result = runCommand(program, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0)
    throw new Error(
      `${program} ${args.slice(0, 2).join(" ")} failed: ${result.error?.message ?? result.stderr.trim()}`,
    );
  return result.stdout.trim();
}

function snapshot(): void {
  const prs = JSON.parse(
    command("gh", [
      "pr",
      "list",
      "--state",
      "open",
      "--limit",
      String(PULL_REQUEST_LIMIT),
      "--json",
      "number,title,isDraft,baseRefName,headRefOid,statusCheckRollup,comments,reviews",
    ]),
  ) as PullRequest[];
  if (prs.length >= PULL_REQUEST_LIMIT)
    throw new Error(`INCOMPLETE: ${PULL_REQUEST_LIMIT} or more open PRs`);
  if (prs.length === 0) console.log("no open pull requests");
  for (const pr of prs)
    console.log(
      `#${pr.number} ${pr.headRefOid.slice(0, 9)} gate=${gateState(pr)} review=${reviewState(pr)}${pr.isDraft ? " draft" : ""} ${pr.title}`,
    );
}

function cancelStale(requested: string | undefined, dryRun: boolean): number {
  const branch = requested ?? command("git", ["branch", "--show-current"]);
  if (!branch) throw new Error("detached HEAD: pass --branch <name>");
  const query = `branch=${encodeURIComponent(branch)}&per_page=100`;
  const runs = unfinishedRuns((status) =>
    command("gh", [
      "api",
      "--paginate",
      "--slurp",
      `repos/{owner}/{repo}/actions/runs?${query}&status=${status}`,
    ]),
  );
  const head = command("gh", [
    "api",
    `repos/{owner}/{repo}/commits/${encodeURIComponent(branch)}`,
    "--jq",
    ".sha",
  ]);
  const defaultBranch = command("gh", [
    "api",
    "repos/{owner}/{repo}",
    "--jq",
    ".default_branch",
  ]);
  const stale = staleRuns(runs, head, branch === defaultBranch);
  console.log(
    `${branch} head ${head.slice(0, 9)}: ${stale.length} superseded run(s)`,
  );
  let failed = 0;
  for (const run of stale) {
    const label = `${run.id} ${run.path} ${run.head_sha.slice(0, 9)}`;
    if (dryRun) {
      console.log(`would cancel ${label}`);
      continue;
    }
    try {
      command("gh", ["run", "cancel", String(run.id)]);
      console.log(`cancelled ${label} (undo: gh run rerun ${run.id})`);
    } catch (error) {
      failed += 1;
      console.error(`could not cancel ${label}: ${String(error)}`);
    }
  }
  return failed > 0 ? 1 : 0;
}

function main(argv: readonly string[]): number {
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: {
        "cancel-stale": { type: "boolean" },
        branch: { type: "string" },
        "dry-run": { type: "boolean" },
      },
    });
    if (values["cancel-stale"])
      return cancelStale(values.branch, values["dry-run"] === true);
    if (values.branch !== undefined || values["dry-run"])
      throw new Error(`--branch and --dry-run need --cancel-stale\n${USAGE}`);
    snapshot();
    return 0;
  } catch (error) {
    console.error(String(error));
    return 2;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
