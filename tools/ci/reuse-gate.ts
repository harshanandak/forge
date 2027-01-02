import { execFileSync } from "node:child_process";

type Run = {
  id: number;
  run_number: number;
  head_sha: string;
  head_repository: { id: number };
  pull_requests: { number: number; base: { ref: string } }[];
  status: string;
  conclusion: string;
};

type Job = {
  steps?: { name: string; conclusion: string }[];
  name: string;
  conclusion: string;
  status: string;
};

function page<T>(raw: string, key: string): T[] {
  const data = JSON.parse(raw) as Record<string, unknown>;
  const rows = data[key];
  if (
    !Array.isArray(rows) ||
    rows.length !== data.total_count ||
    rows.length > 100
  )
    throw new Error("Incomplete Actions page");
  return rows as T[];
}

export function reuseGate(
  head: string,
  repo: number,
  pr: number,
  current: number,
  api: (path: string) => string,
  base = "main",
  policyKey = "",
): boolean {
  if (
    !/^[a-f0-9]{40}$/.test(head) ||
    ![repo, pr, current].every((id) => Number.isSafeInteger(id) && id > 0)
  )
    return false;
  try {
    const runs = page<Run>(
      api(
        `workflows/ci.yml/runs?event=pull_request&head_sha=${head}&per_page=100`,
      ),
      "workflow_runs",
    );
    let newest: Run | undefined;
    const numbers = new Set<number>();
    for (const run of runs) {
      if (run.id === current) continue;
      if (
        !Number.isSafeInteger(run.id) ||
        run.id < 1 ||
        !Number.isSafeInteger(run.run_number) ||
        run.run_number < 1 ||
        numbers.has(run.run_number)
      )
        return false;
      numbers.add(run.run_number);
      if (
        run.head_sha !== head ||
        !Number.isSafeInteger(run.head_repository.id)
      )
        return false;
      if (run.head_repository.id !== repo) continue;
      if (
        !Array.isArray(run.pull_requests) ||
        run.pull_requests.length !== 1 ||
        !Number.isSafeInteger(run.pull_requests[0]?.number)
      )
        return false;
      if (run.pull_requests[0]?.number !== pr) continue;
      if (!newest || run.run_number > newest.run_number) newest = run;
    }
    if (!base || newest?.pull_requests[0]?.base.ref !== base) return false;
    if (newest?.status !== "completed" || newest.conclusion !== "success")
      return false;
    const jobs = page<Job>(api(`runs/${newest.id}/jobs?per_page=100`), "jobs");
    if (
      base === "dev" &&
      (!/^[a-f0-9]{64}$/.test(policyKey) ||
        !jobs.some(
          (job) =>
            job.name === "Changes" &&
            job.conclusion === "success" &&
            job.steps?.some(
              (step) =>
                step.name === "Scope " + policyKey &&
                step.conclusion === "success",
            ),
        ))
    )
      return false;
    const gates = jobs.filter(
      (job) => job.name === (base === "dev" ? "CI Gate (dev)" : "CI Gate"),
    );
    return (
      gates.length === 1 &&
      gates[0]?.status === "completed" &&
      gates[0].conclusion === "success"
    );
  } catch {
    return false;
  }
}

if (import.meta.main) {
  const env = process.env;
  const reuse = reuseGate(
    env.CI_HEAD ?? "",
    Number(env.HEAD_REPO),
    Number(env.PR),
    Number(env.GITHUB_RUN_ID),
    (path) =>
      execFileSync(
        "gh",
        ["api", `repos/${env.GITHUB_REPOSITORY}/actions/${path}`],
        { encoding: "utf8", timeout: 15000, maxBuffer: 8 * 1024 * 1024 },
      ),
    env.GITHUB_BASE_REF ?? "",
    env.POLICY_KEY,
  );
  console.log(`reuse=${reuse}`);
}
