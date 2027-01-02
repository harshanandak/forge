import { spawnSync } from "node:child_process";
import {
  attendedSession,
  type TerminalSession,
} from "../../src/assembly/approval.ts";
import { fullTierJobNames, macJobNames } from "../ci/full-tier.ts";
import { gitExecutable } from "../git-executable.ts";

const macJobs = new Set<string>(macJobNames);
export const requiredJobs = [
  "Changes",
  ...fullTierJobNames.filter((name) => !macJobs.has(name)),
];
export const skippedMacJobs = [
  ...macJobNames,
  "Verify main (macos-latest, Node 24, tests, shard ${{ matrix.shard }})",
  "Verify packed on macOS (Node ${{ matrix.node }})",
  "Native packages on macOS (${{ matrix.key }})",
] as const;
export const devMacSkipNote =
  "dev full run skips macOS tests and darwin packages (darwin-arm64, darwin-x64)";
const allowedSkipped = new Set<string>([
  "PR title",
  "Verify affected",
  "Verify packed affected (ubuntu-latest, Node 24)",
  "Verify affected (ubuntu-latest, Node 24, shard )",
  "Verify affected (ubuntu-latest, Node 24, shard ${{ matrix.shard }})",
  ...skippedMacJobs,
]);
type Api = (url: string) => unknown;
type Row = Record<string, unknown>;
function rows(value: unknown): Row[] {
  if (!Array.isArray(value)) throw Error("Missing GitHub results");
  return value as Row[];
}
const positiveInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
const complete = (row: Row) =>
  row.status === "completed" && row.conclusion === "success";
function evidence(sha: string, api: Api) {
  let reason = "No successful full CI dispatch on dev";
  for (let page = 1; ; page++) {
    const reply = api(
      `actions/workflows/ci.yml/runs?event=workflow_dispatch&branch=dev&head_sha=${sha}&per_page=100&page=${page}`,
    ) as Row;
    const runs = rows(reply.workflow_runs);
    for (const run of runs) {
      if (
        run.path !== ".github/workflows/ci.yml" ||
        run.head_sha !== sha ||
        run.head_branch !== "dev" ||
        run.event !== "workflow_dispatch" ||
        ("tier" in run && run.tier !== "full") ||
        !positiveInt(run.id) ||
        !positiveInt(run.run_attempt)
      )
        continue;
      if (!complete(run)) {
        reason = "Full CI run on dev is not completed successfully";
        continue;
      }
      const missing = new Set(requiredJobs);
      const outcomes = new Map<string, string>();
      const bad: string[] = [];
      let seen = 0;
      let total = -1;
      for (let p = 1; ; p++) {
        const data = api(
          `actions/runs/${run.id}/jobs?filter=latest&per_page=100&page=${p}`,
        ) as Row;
        const count = data.total_count;
        if (
          typeof count !== "number" ||
          !Number.isSafeInteger(count) ||
          count < 0 ||
          (p > 1 && count !== total)
        ) {
          bad.push("incomplete job list");
          break;
        }
        total = count;
        const jobs = rows(data.jobs);
        if (jobs.length > 100 || seen + jobs.length > total) {
          bad.push("incomplete job list");
          break;
        }
        for (const job of jobs) {
          const name = typeof job.name === "string" ? job.name : "";
          const label = name || "<unnamed>";
          const outcome = `${String(job.status)}:${String(job.conclusion)}`;
          const prior = outcomes.get(label);
          const identityOk =
            name.length > 0 &&
            job.head_sha === sha &&
            job.run_id === run.id &&
            positiveInt(job.run_attempt) &&
            job.run_attempt <= run.run_attempt;
          if (!identityOk || (prior !== undefined && prior !== outcome)) {
            bad.push(label);
            continue;
          }
          outcomes.set(label, outcome);
          if (outcome === "completed:skipped" && allowedSkipped.has(name))
            continue;
          if (!complete(job)) bad.push(label);
          missing.delete(name);
        }
        seen += jobs.length;
        if (seen === total) break;
        if (jobs.length === 0) {
          bad.push("incomplete job list");
          break;
        }
      }
      if (missing.size || bad.length)
        reason =
          "Missing or unsuccessful jobs: " + [...missing, ...bad].join(", ");
      else return;
    }
    if (runs.length < 100) throw Error(reason);
  }
}
type Git = (...args: string[]) => string;
export function promote(
  mode: string,
  sha: string,
  git: Git,
  api: Api,
  session: TerminalSession = { env: process.env },
) {
  if (!["check", "advance"].includes(mode) || !/^[a-f0-9]{40}$/i.test(sha))
    throw Error("Expected check or advance and a 40 hex commit");
  if (mode === "advance" && !attendedSession(session))
    throw Error("Requires an attended terminal");
  sha = sha.toLowerCase();
  const refs = git("ls-remote", "--heads", "origin", "main", "dev");
  const head = (branch: string) => {
    const id = refs
      .split("\n")
      .find((line) => line.endsWith("\trefs/heads/" + branch))
      ?.split("\t")[0];
    if (!id || !/^[a-f0-9]{40}$/.test(id))
      throw Error("Missing origin/" + branch);
    return id;
  };
  const main = head("main");
  const ancestor = (a: string, b: string, message: string) => {
    try {
      git("--no-replace-objects", "merge-base", "--is-ancestor", a, b);
    } catch {
      throw Error(message + " (fetch origin first)");
    }
  };
  if (git("cat-file", "-t", sha) !== "commit") throw Error("Expected a commit");
  ancestor(sha, head("dev"), "Commit is outside dev");
  ancestor(main, sha, "main must be an ancestor");
  evidence(sha, api);
  if (mode === "advance") {
    try {
      const pushed = git(
        "push",
        "--porcelain",
        "--no-follow-tags",
        "origin",
        sha + ":refs/heads/main",
      );
      if (!/^\t|^ \t/m.test(pushed)) throw Error("main moved");
    } catch {
      throw Error("main moved or push refused. Check again");
    }
  }
}
function command(file: string, ...args: string[]) {
  const result = spawnSync(file, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: 60000,
  });
  if (result.status !== 0) throw Error("Promotion command failed: " + args[0]);
  return result.stdout.trim();
}
if (import.meta.main) {
  try {
    const gh = Bun.which("gh") ?? "gh",
      repo = "repos/harshanandak/forge/";
    const [mode, sha] = process.argv.slice(2);
    promote(
      mode ?? "",
      sha ?? "",
      (...args) => command(gitExecutable(), ...args),
      (url) => JSON.parse(command(gh, "api", repo + url)),
    );
    console.log(mode, sha, "passed (" + devMacSkipNote + ")");
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Promotion failed");
    process.exitCode = 1;
  }
}
