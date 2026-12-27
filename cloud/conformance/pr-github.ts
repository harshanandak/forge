const head = "a".repeat(40),
  merge = "b".repeat(40),
  tip = "c".repeat(40),
  at = "2026-11-13T10:00:00.000Z";
export const mergePolicy = {
  project: "a",
  repositoryId: 42,
  baseBranch: "main",
  version: "1",
  producer: {
    repositoryId: 42,
    appId: 15368,
    workflowId: 99,
    workflowPath: ".github/workflows/ci.yml",
    workflowDigest:
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  },
  requiredChecks: ["CI Gate"],
};
export type GithubState = {
  prState: "merged" | "open" | "closed";
  pending: boolean;
  failingCheck: boolean;
  headMismatch: boolean;
  behindTarget: boolean;
  repoId: number;
  repoSlug: string;
  calls: string[];
  tokenRequests: unknown[];
  prReads: number;
  onFirstPull?: () => Promise<void> | void;
};

export function fakeGithub(state: Partial<GithubState> = {}) {
  const current: GithubState = {
    prState: "merged",
    pending: false,
    failingCheck: false,
    headMismatch: false,
    behindTarget: false,
    repoId: 42,
    repoSlug: "acme/forge",
    calls: [],
    tokenRequests: [],
    prReads: 0,
    ...state,
  };
  const respond = async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    current.calls.push(url);
    const path = new URL(url).pathname;
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    if (path.endsWith("/access_tokens")) {
      if (typeof init?.body === "string")
        current.tokenRequests.push(JSON.parse(init.body));
      return json(
        {
          token: "fixture-token",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          permissions: {
            actions: "read",
            checks: "read",
            contents: "read",
            metadata: "read",
            pull_requests: "read",
          },
          repository_selection: "selected",
          repositories: [{ id: current.repoId }],
        },
        201,
      );
    }
    if (path.endsWith("/pulls/490")) {
      current.prReads++;
      if (current.prReads === 1) await current.onFirstPull?.();
      return json({
        number: 490,
        node_id: "PR_example",
        head: { sha: head },
        base: { repo: { id: current.repoId }, ref: "main" },
        state: current.prState === "open" ? "open" : "closed",
        merged: current.prState === "merged",
        merged_at: current.prState === "merged" ? at : null,
        merge_commit_sha: current.prState === "merged" ? merge : null,
      });
    }
    if (path.endsWith("/git/ref/heads/main"))
      return json({
        ref: "refs/heads/main",
        object: {
          type: "commit",
          sha: current.behindTarget ? tip : merge,
        },
      });
    if (path.includes("/compare/"))
      return json(
        current.behindTarget
          ? {
              base_commit: { sha: merge },
              merge_base_commit: { sha: tip },
              status: "behind",
              ahead_by: 0,
              behind_by: 1,
            }
          : {
              base_commit: { sha: merge },
              merge_base_commit: { sha: merge },
              status: "identical",
              ahead_by: 0,
              behind_by: 0,
            },
      );
    if (path.endsWith("/contents/.github/workflows/ci.yml"))
      return json({
        type: "file",
        path: ".github/workflows/ci.yml",
        encoding: "base64",
        content: "YWJj",
        size: 3,
      });
    const runSha = current.headMismatch ? head : merge;
    const status = current.pending ? "in_progress" : "completed";
    const conclusion = current.pending
      ? null
      : current.failingCheck
        ? "failure"
        : "success";
    const completedAt = current.pending ? null : at;
    const outcome = {
      head_sha: runSha,
      name: "CI Gate",
      status,
      conclusion,
      completed_at: completedAt,
    };
    if (path.endsWith("check-suites/401"))
      return json({
        id: 401,
        head_sha: runSha,
        repository: { id: current.repoId },
        app: { id: 15368 },
      });
    if (path.endsWith("check-suites/401/check-runs"))
      return json({
        total_count: 1,
        check_runs: [
          {
            ...outcome,
            id: 301,
            app: { id: 15368 },
            check_suite: { id: 401 },
          },
        ],
      });
    if (path.endsWith("/jobs"))
      return json({
        total_count: 1,
        jobs: [
          {
            ...outcome,
            id: 501,
            run_id: 201,
            run_attempt: 1,
            check_run_url: `https://api.github.com/repos/${current.repoSlug}/check-runs/301`,
          },
        ],
      });
    const run = {
      id: 201,
      run_number: 10,
      run_attempt: 1,
      workflow_id: 99,
      path: ".github/workflows/ci.yml",
      repository: { id: current.repoId },
      head_sha: runSha,
      check_suite_id: 401,
      status,
      conclusion,
    };
    if (path.endsWith("/actions/workflows/99/runs"))
      return json({ total_count: 1, workflow_runs: [run] });
    if (path.endsWith("/attempts/1")) return json(run);
    throw new Error(`Unexpected GitHub path ${path}`);
  };
  return { state: current, respond };
}

export function github(state: Partial<GithubState> = {}) {
  const { state: current, respond } = fakeGithub(state);
  const original = globalThis.fetch;
  globalThis.fetch = respond as typeof fetch;
  return {
    state: current,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}
