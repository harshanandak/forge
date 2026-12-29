import { appendFileSync } from "node:fs";
import { fullTierJobNames } from "../ci/full-tier.ts";

const shaPattern = /^[a-f0-9]{40}$/;

type SourceInput = { repo: string; sha: string; recovery: boolean };
type RunObject = Record<string, unknown>;
type SourceResponse = {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
};
export type SourceFetch = (
  url: string,
  init: { headers: { Authorization: string }; redirect: "manual" },
) => Promise<SourceResponse>;
export type SourceOutput = (text: string) => void;

class SourceFailure extends Error {}

function failure(message: string): never {
  throw new SourceFailure(message);
}

const object = (value: unknown): RunObject | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as RunObject)
    : undefined;

function mismatch(field: string): never {
  failure(`release source: ${field} mismatch`);
}

export function assertRunId(runId: string): void {
  if (!/^[0-9]+$/.test(runId)) failure("release source: invalid run id");
}

export function sourceSha(run: unknown, input: SourceInput): string {
  const value = object(run);
  if (!value) failure("release source: run must be an object");
  if (object(value.repository)?.full_name !== input.repo)
    mismatch("repository.full_name");
  if (object(value.head_repository)?.full_name !== input.repo)
    mismatch("head_repository.full_name");
  const expected = {
    path: ".github/workflows/ci.yml",
    event: "workflow_dispatch",
    head_branch: "main",
    status: "completed",
    conclusion: "success",
  } as const;
  for (const [field, wanted] of Object.entries(expected))
    if (value[field] !== wanted) mismatch(field);
  const sha = value.head_sha;
  if (typeof sha !== "string" || !shaPattern.test(sha))
    failure("release source: head_sha invalid");
  if (!input.recovery && sha !== input.sha)
    failure("release source: head_sha differs from dispatch sha");
  return sha;
}

const required = (env: NodeJS.ProcessEnv, name: string): string => {
  const value = env[name];
  if (!value) failure(`release source: missing ${name}`);
  return value;
};

type GitHub = (path: string) => Promise<unknown>;
type ProofRun = { id: number; attempt: number; sha: string };

function github(fetchRun: SourceFetch, base: string, token: string): GitHub {
  return async (path) => {
    let response: SourceResponse;
    try {
      response = await fetchRun(base + path, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: "manual",
      });
    } catch {
      failure("release source: GitHub API request failed");
    }
    if (!response.ok)
      failure(`release source: GitHub API HTTP ${response.status}`);
    try {
      return await response.json();
    } catch {
      failure("release source: unreadable JSON");
    }
  };
}

function integer(value: unknown, field: string, minimum = 1): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum
  )
    mismatch(field);
  return value;
}

async function* pages(
  get: GitHub,
  path: string,
  key: "jobs" | "workflow_runs",
) {
  const separator = path.includes("?") ? "&" : "?";
  let total = 0;
  let seen = 0;
  for (let page = 1; ; page++) {
    const data = object(
      await get(`${path}${separator}per_page=100&page=${page}`),
    );
    const count = integer(data?.total_count, `${key} total_count`, 0);
    const rows: unknown = data?.[key];
    if (page === 1) total = count;
    if (
      count !== total ||
      !Array.isArray(rows) ||
      rows.length > 100 ||
      seen + rows.length > total ||
      (rows.length === 0 && seen < total)
    )
      mismatch(`${key} pagination`);
    seen += rows.length;
    for (const row of rows) {
      const value = object(row);
      if (!value) mismatch(`${key} row`);
      yield value;
    }
    if (seen === total) return;
  }
}

async function mainTip(get: GitHub): Promise<string> {
  const ref = object(await get("/git/ref/heads/main"));
  const sha = object(ref?.object)?.sha;
  if (
    ref?.ref !== "refs/heads/main" ||
    typeof sha !== "string" ||
    !shaPattern.test(sha)
  )
    mismatch("main ref");
  return sha;
}

function proofRun(run: unknown, input: SourceInput): ProofRun {
  const sha = sourceSha(run, input);
  const value = object(run);
  return {
    id: integer(value?.id, "run ID"),
    attempt: integer(value?.run_attempt, "run attempt"),
    sha,
  };
}

async function latestMainRun(
  get: GitHub,
  repo: string,
  sha: string,
): Promise<ProofRun> {
  const path = `/actions/workflows/ci.yml/runs?branch=main&event=workflow_dispatch&head_sha=${sha}`;
  const known = new Set<number>();
  let latest: RunObject | undefined;
  let highest = 0;
  for await (const row of pages(get, path, "workflow_runs")) {
    const ordinal = integer(row.run_number, "run number");
    if (known.has(ordinal)) mismatch("duplicate run number");
    known.add(ordinal);
    if (ordinal > highest) {
      latest = row;
      highest = ordinal;
    }
  }
  if (!latest)
    failure("release source: missing full CI run started by hand on main");
  return proofRun(latest, { repo, sha, recovery: false });
}

function assertSameAttempt(old: ProofRun, current: ProofRun): void {
  if (
    current.id !== old.id ||
    current.attempt !== old.attempt ||
    current.sha !== old.sha
  )
    mismatch("latest CI run or attempt");
}

async function requireJobs(
  get: GitHub,
  run: ProofRun,
  names: readonly string[],
): Promise<void> {
  const required = new Set(names);
  const seen = new Set<string>();
  const path = `/actions/runs/${run.id}/attempts/${run.attempt}/jobs`;
  for await (const job of pages(get, path, "jobs")) {
    const { name } = job;
    if (typeof name !== "string") mismatch("CI job name");
    if (!required.has(name)) continue;
    if (
      seen.has(name) ||
      job.status !== "completed" ||
      job.conclusion !== "success" ||
      job.run_id !== run.id ||
      job.run_attempt !== run.attempt ||
      job.head_sha !== run.sha
    )
      mismatch(`CI job ${name}`);
    seen.add(name);
  }
  const missing = names.filter((name) => !seen.has(name));
  if (missing.length)
    failure(
      `release source: missing CI jobs: ${missing.join(", ")}. Re-run all jobs.`,
    );
}

export async function runSource(
  env: NodeJS.ProcessEnv,
  fetchRun: SourceFetch = fetch,
  writeOutput?: SourceOutput,
): Promise<number> {
  try {
    const runId = required(env, "RUN_ID");
    const readbackOnly = required(env, "READBACK_ONLY");
    const token = required(env, "GH_TOKEN");
    const api = required(env, "GITHUB_API_URL");
    const repo = required(env, "GITHUB_REPOSITORY");
    const sha = required(env, "GITHUB_SHA");
    const output = required(env, "GITHUB_OUTPUT");
    assertRunId(runId);
    const get = github(fetchRun, `${api}/repos/${repo}`, token);
    const recovery = readbackOnly === "true";
    const sourcePath = `/actions/runs/${runId}`;
    const source = proofRun(await get(sourcePath), { repo, sha, recovery });
    if (String(source.id) !== runId) mismatch("source run ID");

    const live = await mainTip(get);
    if (!recovery && live !== sha) mismatch("live main SHA");
    if (env.APPROVED_MAIN_SHA !== undefined && env.APPROVED_MAIN_SHA !== live)
      mismatch("approved main SHA");

    const current = await latestMainRun(get, repo, live);
    if (source.sha === live) {
      assertSameAttempt(source, current);
    } else {
      await requireJobs(get, source, ["Pack artifact", "CI Gate"]);
    }
    await requireJobs(get, current, fullTierJobNames);

    if (source.sha !== live)
      assertSameAttempt(
        source,
        proofRun(await get(sourcePath), { repo, sha, recovery }),
      );
    assertSameAttempt(current, await latestMainRun(get, repo, live));
    if ((await mainTip(get)) !== live) mismatch("live main SHA");
    const result = `source_sha=${source.sha}\nmain_sha=${live}\n`;
    try {
      if (writeOutput) writeOutput(result);
      else appendFileSync(output, result);
    } catch {
      failure("release source: output write failed");
    }
    return 0;
  } catch (error) {
    console.error(
      error instanceof SourceFailure ? error.message : "release source: failed",
    );
    return 1;
  }
}

if (import.meta.main) process.exitCode = await runSource(process.env);
