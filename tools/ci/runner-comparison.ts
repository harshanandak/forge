import { appendFileSync } from "node:fs";

export type ApiJob = {
  name: string;
  conclusion: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  steps?: {
    name: string;
    started_at: string | null;
    completed_at: string | null;
  }[];
};
export type JobsResponse = { total_count: number; jobs: ApiJob[] };
type Metric = { median: number; min: number; max: number } | null;

const nameRe = /^cmp-([^/]+) \/ ([^/]+) \/ #\d+$/;
const setupRe = /^(Checkout|Setup |Install)/i;
const workRe = /^(Work|Test)$/;
const order = ["ubuntu-latest", "ubuntu-24.04-arm", "ubuntu-slim"];

const secs = (a?: string | null, b?: string | null) =>
  a && b && Number.isFinite(Date.parse(b) - Date.parse(a))
    ? (Date.parse(b) - Date.parse(a)) / 1000
    : null;

const sum = (steps: NonNullable<ApiJob["steps"]>, re: RegExp) => {
  const ds = steps
    .filter((s) => re.test(s.name))
    .map((s) => secs(s.started_at, s.completed_at))
    .filter((v): v is number => v !== null);
  return ds.length ? ds.reduce((a, b) => a + b, 0) : null;
};

const stats = (xs: (number | null)[]): Metric => {
  const s = xs.filter((v): v is number => v !== null).toSorted((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  const median = s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
  return { median, min: s[0]!, max: s[s.length - 1]! };
};

const fmt = (m: Metric) =>
  m
    ? `${m.median.toFixed(1)} (${m.min.toFixed(1)}–${m.max.toFixed(1)})`
    : "n/a";

export function summarizeRunnerComparison(res: JobsResponse) {
  const groups = new Map<
    string,
    { runner: string; job: string; items: ApiJob[] }
  >();
  for (const item of res.jobs) {
    const m = nameRe.exec(item.name);
    if (!m?.[1] || !m[2]) continue;
    const key = `${m[1]}\0${m[2]}`;
    const g = groups.get(key) ?? { job: m[1], runner: m[2], items: [] };
    g.items.push(item);
    groups.set(key, g);
  }
  const rank = (r: string) => (order.includes(r) ? order.indexOf(r) : 99);
  return [...groups.values()]
    .map(({ runner, job, items }) => ({
      runner,
      job,
      repeats: items.length,
      passed: items.filter((i) => i.conclusion === "success").length,
      failed: items.filter(
        (i) => i.started_at && i.conclusion && i.conclusion !== "success",
      ).length,
      unstarted: items.filter((i) => !i.started_at).length,
      wait: stats(items.map((i) => secs(i.created_at, i.started_at))),
      run: stats(items.map((i) => secs(i.started_at, i.completed_at))),
      setup: stats(items.map((i) => sum(i.steps ?? [], setupRe))),
      test: stats(items.map((i) => sum(i.steps ?? [], workRe))),
    }))
    .toSorted(
      (a, b) =>
        a.job.localeCompare(b.job) ||
        rank(a.runner) - rank(b.runner) ||
        a.runner.localeCompare(b.runner),
    );
}

export function formatSummaryTable(
  rows: ReturnType<typeof summarizeRunnerComparison>,
) {
  const lines = [
    "| Runner | Job | Repeats | Wait (s) | Run (s) | Setup (s) | Test (s) | Result |",
    "| --- | --- | ---: | --- | --- | --- | --- | --- |",
    ...rows.map((r) => {
      const res = [
        r.passed ? `${r.passed} pass` : "",
        r.failed ? `${r.failed} fail` : "",
        r.unstarted ? `${r.unstarted} unstarted` : "",
      ]
        .filter(Boolean)
        .join(", ");
      return `| ${r.runner} | ${r.job} | ${r.repeats} | ${fmt(r.wait)} | ${fmt(r.run)} | ${fmt(r.setup)} | ${fmt(r.test)} | ${res || "none"} |`;
    }),
  ];
  return lines.join("\n") + "\n";
}

if (import.meta.main) {
  const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: id } = process.env;
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  if (!repo || !id || !token) throw new Error("Missing GitHub env vars");
  const jobs: ApiJob[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const r = await fetch(
      `https://api.github.com/repos/${repo}/actions/runs/${id}/jobs?per_page=100&page=${page}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
        },
      },
    );
    if (!r.ok) throw new Error(`GitHub API ${r.status}`);
    const body = (await r.json()) as JobsResponse;
    jobs.push(...body.jobs);
    if (jobs.length >= body.total_count || !body.jobs.length) break;
  }
  const table = formatSummaryTable(
    summarizeRunnerComparison({ total_count: jobs.length, jobs }),
  );
  process.stdout.write(table);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, table);
}
