import { spawnSync } from "node:child_process";
import {
  attendedSession,
  type TerminalSession,
} from "../../src/assembly/approval.ts";
import { gitExecutable } from "../git-executable.ts";

const shards = (prefix: string, count: number, suffix = ")") =>
  Array.from(
    { length: count },
    (_, i) => prefix + " " + (i + 1) + "/" + count + suffix,
  );
export const requiredJobs = [
  "Changes",
  "Structure guards",
  "Lint and format",
  "Pack artifact",
  "Serve conformance (packed)",
  "Speed (ubuntu-latest, Node 24)",
  "Speed main (windows-latest, Node 24)",
  "Comment guard (windows-latest, Node 24)",
  ...shards("Verify (ubuntu-latest, Node 24, tests, shard", 2),
  ...shards("Verify (windows-latest, Node 24, tests, shard", 4),
  ...shards("Verify main (ubuntu-latest, Node 26, tests, shard", 2),
  ...shards("Verify main (macos-latest, Node 24, tests, shard", 3),
  ...shards("Verify Node 26 (windows-latest, tests)", 3, ""),
  ...["ubuntu", "windows", "macos"].flatMap((os) =>
    [24, 26].map((node) => `Verify packed (${os}-latest, Node ${node})`),
  ),
  "Native client (ubuntu-latest)",
  "Native client (windows-latest)",
  "Native client on macOS",
  ..."linux-x64 linux-arm64 darwin-arm64 darwin-x64 win32-x64"
    .split(" ")
    .map((key) => `Native packages (${key})`),
  "CI Gate",
];
type Api = (url: string) => unknown;
type Row = Record<string, unknown>;
function rows(value: unknown): Row[] {
  if (!Array.isArray(value)) throw Error("Missing GitHub results");
  return value as Row[];
}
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
        typeof run.id !== "number" ||
        !Number.isSafeInteger(run.id) ||
        typeof run.run_attempt !== "number" ||
        !Number.isSafeInteger(run.run_attempt)
      )
        continue;
      const missing = new Set(requiredJobs);
      const bad: string[] = [];
      let seen = 0;
      for (let p = 1; ; p++) {
        const data = api(
          `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100&page=${p}`,
        ) as Row;
        const jobs = rows(data.jobs);
        for (const job of jobs) {
          const name = String(job.name);
          if (
            job.conclusion === "skipped" &&
            [
              "PR title",
              "Verify affected",
              "Verify packed affected (ubuntu-latest, Node 24)",
              "Verify affected (ubuntu-latest, Node 24, shard )",
              "Verify affected (ubuntu-latest, Node 24, shard ${{ matrix.shard }})",
            ].includes(name)
          )
            continue;
          if (
            !complete(job) ||
            job.head_sha !== sha ||
            job.run_id !== run.id ||
            job.run_attempt !== run.run_attempt
          )
            bad.push(name);
          missing.delete(name);
        }
        seen += jobs.length;
        if (seen === data.total_count) break;
        if (
          jobs.length < 100 ||
          typeof data.total_count !== "number" ||
          seen > data.total_count
        ) {
          bad.push("incomplete job list");
          break;
        }
      }
      if (missing.size || bad.length)
        reason =
          "Missing or unsuccessful jobs: " + [...missing, ...bad].join(", ");
      else if (complete(run)) return;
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
    console.log(mode, sha, "passed");
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Promotion failed");
    process.exitCode = 1;
  }
}
