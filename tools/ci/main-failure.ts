import { readFileSync } from "node:fs";
import {
  validateOrigin,
  validateProject,
} from "../../src/adapters/http/origin.ts";

const repository = "harshanandak/forge";
const ref = "refs/heads/main";
const targets = [
  { file: "ci.yml", event: "push", branch: "main" },
  { file: "ci-macos-nightly.yml", event: "schedule", branch: "main" },
  { file: "ci.yml", event: "push", branch: "dev" },
  { file: "ci.yml", event: "workflow_dispatch", branch: "dev" },
];
const context = { actor: { kind: "agent", id: "ci-main-failure" } };
const unconfiguredNotice =
  "::notice::Main CI failure reporter is not configured; skipping";
const blank = (value: string | undefined) => !value?.trim();
const day = 86_400_000;
const rerunSearchDays = 32;
const sweepSliceDays = 8;
const isoSecond = (time: number) =>
  new Date(time).toISOString().replace(/\.\d{3}Z$/, "Z");

function sweepRanges(now: number) {
  const ranges: string[] = [];
  for (
    let from = now - rerunSearchDays * day;
    from < now;
    from += sweepSliceDays * day
  ) {
    const next = from + sweepSliceDays * day;
    ranges.push(
      next < now
        ? `${isoSecond(from)}..${isoSecond(next - 1_000)}`
        : `>=${isoSecond(from)}`,
    );
  }
  return ranges;
}
type Fetch = (url: string, init: RequestInit) => Promise<Response>;
type Job = Pick<Run, "id" | "conclusion"> & { name: string };
type IssueList = { items: Issue[]; truncated: boolean };

type Run = Record<"id" | "run_attempt", number> &
  Record<"head_branch" | "head_sha" | "path" | "event" | "status", string> & {
    repository?: { full_name: string };
    head_repository?: { full_name: string };
    conclusion: string | null;
    created_at?: string;
    run_number?: number;
    updated_at: string;
  };
interface Event {
  repository?: { full_name: string; default_branch: string };
  action?: string;
  workflow_run?: Run;
}
type Issue = { id: string; kind: string; labels: string[] };

class ReportError extends Error {}
const positive = (id: number) => Number.isSafeInteger(id) && id > 0;

function targetFor(run: Run) {
  if (
    run.repository?.full_name !== repository ||
    run.head_repository?.full_name !== repository
  )
    return;
  const path = strippedPath(run);
  return targets.find(
    ({ file, event, branch }) =>
      path === `.github/workflows/${file}` &&
      run.event === event &&
      run.head_branch === branch,
  );
}

const red = ({ conclusion }: Job | Run) =>
  conclusion === "failure" || conclusion === "cancelled";

const strippedPath = (run: Run) =>
  run.path?.replace(/@(?:refs\/heads\/)?(main|dev)$/, (suffix, branch) =>
    branch === run.head_branch ? "" : suffix,
  );

function newer(a: Run, b: Run) {
  const aNumber = a.run_number;
  const bNumber = b.run_number;
  if (
    typeof aNumber === "number" &&
    typeof bNumber === "number" &&
    Number.isSafeInteger(aNumber) &&
    Number.isSafeInteger(bNumber) &&
    aNumber !== bNumber
  )
    return aNumber > bNumber;
  const aCreated = Date.parse(a.created_at ?? "");
  const bCreated = Date.parse(b.created_at ?? "");
  if (
    Number.isFinite(aCreated) &&
    Number.isFinite(bCreated) &&
    aCreated !== bCreated
  )
    return aCreated > bCreated;
  return a.id > b.id;
}

function supersededCancel(run: Run, candidates: readonly Run[]) {
  if (run.conclusion !== "cancelled") return false;
  return candidates.some(
    (other) =>
      other.id !== run.id &&
      targetFor(other) === targetFor(run) &&
      newer(other, run),
  );
}

export function preflight(env: NodeJS.ProcessEnv, value: unknown) {
  const outside = new ReportError("Event is outside the admitted scope");
  if (env.GITHUB_REPOSITORY !== repository || env.GITHUB_REF !== ref)
    throw outside;
  if (env.GITHUB_EVENT_NAME === "schedule") return;
  const event = value as Event | null;
  const run = event?.workflow_run;
  if (
    env.GITHUB_EVENT_NAME === "workflow_run" &&
    event?.repository?.full_name === repository &&
    event.repository.default_branch === "main" &&
    event.action === "completed" &&
    run &&
    run.event !== "workflow_dispatch" &&
    targetFor(run) &&
    positive(run.id) &&
    positive(run.run_attempt) &&
    run.status === "completed" &&
    red(run)
  )
    return run;
  throw outside;
}

function completion(run: Run) {
  const time = Date.parse(run.updated_at);
  if (!Number.isFinite(time)) throw new ReportError("Invalid run timestamp");
  return time;
}

export async function report(
  env: NodeJS.ProcessEnv,
  event: unknown,
  fetcher: Fetch,
  now: number,
) {
  const triggered = preflight(env, event);
  const token = env.FORGE_CI_DEVICE_TOKEN;
  const url = env.FORGE_CI_CLOUD_URL;
  const cloudProject = env.FORGE_CI_CLOUD_PROJECT;
  if (blank(token) && blank(url) && blank(cloudProject)) {
    console.log(unconfiguredNotice);
    return;
  }
  if (blank(token)) throw new ReportError("FORGE_CI_DEVICE_TOKEN is missing");
  const origin = validateOrigin(url ?? "");
  const project = validateProject(cloudProject ?? "");
  const api = `https://api.github.com/repos/${repository}/actions`;
  const authority = `${origin}/p/${project}/command`;

  async function json<T>(url: string, auth: string, op: string, body?: string) {
    const response = await fetcher(url, {
      headers: {
        authorization: `Bearer ${auth}`,
        "content-type": "application/json",
      },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      ...(body && { method: "POST", body }),
    }).catch(() => {
      throw new ReportError(`${op} transport failed`);
    });
    if (!response.ok)
      throw new ReportError(`${op} failed (HTTP ${response.status})`);
    return (await response.json()) as T;
  }
  const github = <T>(path: string) =>
    json<T>(`${api}/${path}`, env.GH_TOKEN ?? "", "GitHub Actions read");
  async function command<T>(op: string, requestId: string, input: object) {
    const body = JSON.stringify({ op, requestId, input, context });
    const reply = await json<{ ok: boolean; op: string; result: T }>(
      authority,
      token!,
      op,
      body,
    );
    if (reply?.ok !== true || reply.op !== op || !reply.result)
      throw new ReportError(`${op} returned an invalid result`);
    return reply.result;
  }
  async function pages<T extends { id: number }>(
    path: string,
    key: string,
    filters = "",
  ) {
    const rows: T[] = [];
    let total = 0;
    const incomplete = new ReportError(`Incomplete pagination for ${key}`);
    for (let page = 1; ; page++) {
      const result = await github<Record<string, unknown>>(
        `${path}?per_page=100&page=${page}${filters}`,
      );
      const batch = result?.[key] as T[];
      if (page === 1) total = Number(result?.total_count);
      if (
        result?.total_count !== total ||
        (filters !== "" && total >= 1_000) ||
        !Array.isArray(batch) ||
        batch.length !== Math.min(100, total - rows.length)
      )
        throw incomplete;
      rows.push(...batch);
      if (rows.length === total) break;
    }
    const ids = rows.map((row) => row?.id);
    if (!ids.every(positive) || new Set(ids).size !== total) throw incomplete;
    return rows;
  }
  async function file(run: Run, path: string) {
    const requestId = `ci-main-failure:${repository.replace("/", ".")}:${run.id}:${run.run_attempt}`;
    const marker = `ci-main-run:${run.id}:${run.run_attempt}`;
    const list = await command<IssueList>("issue.list", `${requestId}:list`, {
      labels: [marker],
      limit: 2,
    });
    if (
      list.truncated !== false ||
      !Array.isArray(list.items) ||
      list.items.length > 1
    )
      throw new ReportError("Incomplete or ambiguous CI issue marker search");
    let issue = list.items[0];
    if (list.items.length === 0) {
      const jobs = await pages<Job>(`${path}/jobs`, "jobs");
      const failed = jobs.filter(red).sort((a, b) => a.id - b.id);
      const deadline = new Date(completion(run) + day).toISOString();
      const body = [
        `Commit: ${run.head_sha}`,
        `Run attempt: https://github.com/${repository}/actions/${path}`,
        `Triage deadline (UTC): ${deadline}`,
        "Failed or cancelled jobs:",
        ...failed.map(({ name, conclusion }) => `- ${name} (${conclusion})`),
      ].join("\n");
      issue = await command<Issue>("issue.create", requestId, {
        title: `${run.head_branch === "dev" ? "Dev" : "Main"}${run.event === "workflow_dispatch" ? " full" : ""} CI ${run.conclusion}: run ${run.id}, attempt ${run.run_attempt}`,
        kind: "bug",
        labels: ["p1", "area:ci", "ci-main-breakage", marker],
        body,
      });
    }
    if (!issue || !matches(issue, marker))
      throw new ReportError("Invalid CI issue marker");
    const { id } = issue;
    const shown = await command<Issue>("issue.show", `${requestId}:show`, {
      id,
    });
    if (shown.id !== id || !matches(shown, marker))
      throw new ReportError("CI issue readback mismatch");
  }

  const cutoff = now - day;
  async function newerRuns(run: Run) {
    const entry = targetFor(run);
    if (!entry) throw new ReportError("Unexpected GitHub run identity");
    const { file, event: workflowEvent } = entry;
    const createdAt = Date.parse(run.created_at ?? "");
    const since = Number.isFinite(createdAt) ? createdAt : completion(run);
    const created = `>=${new Date(since).toISOString()}`;
    const filters = new URLSearchParams({
      branch: run.head_branch,
      event: workflowEvent,
      created,
    });
    return pages<Run>(`workflows/${file}/runs`, "workflow_runs", `&${filters}`);
  }
  async function reconcile(latest: Run, candidates?: readonly Run[]) {
    if (!positive(latest.run_attempt)) throw new ReportError("Invalid attempt");
    for (let n = latest.run_attempt; n > 0; n--) {
      const path = `runs/${latest.id}/attempts/${n}`;
      const run = await github<Run>(path);
      if (
        run?.id !== latest.id ||
        targetFor(run) !== targetFor(latest) ||
        run.run_attempt !== n ||
        !/^[a-f0-9]{40}$/.test(run.head_sha)
      )
        throw new ReportError("Unexpected GitHub run identity");
      if (!triggered && completion(run) < cutoff) return;
      if (run.status === "completed" && red(run)) {
        if (run.conclusion === "cancelled") {
          candidates ??= await newerRuns(run);
          if (!supersededCancel(run, candidates)) await file(run, path);
        } else await file(run, path);
      } else if (triggered)
        throw new ReportError("Expected a completed red run");
      if (triggered) return;
    }
  }
  if (triggered) return reconcile(triggered);
  const failures: string[] = [];
  const ranges = sweepRanges(now);
  for (const target of targets) {
    const { file, event, branch } = target;
    const path = `workflows/${file}/runs`;
    const runs: Run[] = [];
    let incomplete = false;
    for (const created of ranges) {
      const filters = new URLSearchParams({ branch, event, created });
      const slice = await pages<Run>(
        path,
        "workflow_runs",
        `&${filters}`,
      ).catch((error) => {
        incomplete = true;
        failures.push(diagnostic(error));
        return [];
      });
      runs.push(...slice);
    }
    const admittedRuns = runs.filter((run) => targetFor(run) === target);
    for (const run of admittedRuns)
      try {
        if (completion(run) >= cutoff)
          await reconcile(run, incomplete ? undefined : admittedRuns);
      } catch (error) {
        failures.push(diagnostic(error));
      }
  }
  if (failures.length) throw new ReportError(failures.join("\n"));
}

function matches({ id, kind, labels }: Issue, marker: string) {
  return (
    kind === "bug" &&
    /^[a-z0-9-]+-\d+$/.test(id) &&
    Array.isArray(labels) &&
    labels.includes(marker)
  );
}

function diagnostic(error: unknown) {
  return error instanceof ReportError
    ? error.message
    : "Unexpected main CI reporter failure";
}

if (import.meta.main) {
  try {
    const event: unknown = JSON.parse(
      readFileSync(process.env.GITHUB_EVENT_PATH ?? "", "utf8"),
    );
    if (process.argv[2] === "--preflight") preflight(process.env, event);
    else await report(process.env, event, fetch, Date.now());
  } catch (error) {
    console.error(diagnostic(error));
    process.exitCode = 1;
  }
}
