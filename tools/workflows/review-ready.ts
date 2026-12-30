import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  command,
  gateState,
  reviewState,
  type PullRequest,
} from "./ci-drain.ts";

const query = `query($owner:String!,$repo:String!,$pr:Int!,$endCursor:String){
repository(owner:$owner,name:$repo){pullRequest(number:$pr){
state isDraft headRefOid
comments(last:100){totalCount nodes{author{login} body createdAt}}
reviews(last:100){totalCount nodes{author{login} commit{oid} createdAt}}
reviewThreads(first:100,after:$endCursor){totalCount nodes{isResolved} pageInfo{hasNextPage endCursor}}
commits(last:1){nodes{commit{oid pushedDate statusCheckRollup{contexts(first:100){
totalCount nodes{... on CheckRun{name databaseId status conclusion startedAt completedAt}
... on StatusContext{context state createdAt}}}}}}}
}}}`;
type Connection<T> = { totalCount: number; nodes: T[] };
type Job = {
  name: string;
  databaseId: number;
  status: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
};
type Context = Job | { context: string; state: string; createdAt: string };
type Live = { state: string; isDraft: boolean; headRefOid: string };
type Dated<T> = T & { createdAt: string };
type Snapshot = Live & {
  comments: Connection<Dated<PullRequest["comments"][number]>>;
  reviews: Connection<Dated<PullRequest["reviews"][number]>>;
  reviewThreads: {
    totalCount: number;
    nodes: { isResolved: boolean }[];
    pageInfo: { hasNextPage: boolean };
  };
  commits: {
    nodes: {
      commit: {
        oid: string;
        pushedDate: string | null;
        statusCheckRollup: { contexts: Connection<Context> } | null;
      };
    }[];
  };
};
function complete<T>({ nodes, totalCount }: Connection<T>) {
  if (!Array.isArray(nodes) || nodes.length !== totalCount) throw Error();
  return nodes;
}
const limit =
  /^You have reached your Codex usage limits for code reviews\.(?: You can see your limits in the \[[^\]\r\n]+\]\(https:\/\/chatgpt\.com\/codex\/cloud\/settings\/usage\)\.)?$/;
function codexState(
  snapshot: Snapshot,
  pr: PullRequest,
  pushed: string | null,
) {
  const latest = [...snapshot.comments.nodes, ...snapshot.reviews.nodes]
    .filter((a) => a.author?.login === "chatgpt-codex-connector")
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  if (
    latest &&
    "body" in latest &&
    limit.test(latest.body.trim()) &&
    pushed &&
    Date.parse(latest.createdAt) > Date.parse(pushed)
  )
    return "quota-exhausted";
  const state = reviewState(pr);
  return state === "clean" || state === "findings" ? state : "pending";
}
function newest(contexts: Context[]) {
  const jobs = new Map<string, Job>();
  for (const context of contexts) {
    const job =
      "context" in context
        ? {
            name: context.context,
            databaseId: Date.parse(context.createdAt),
            startedAt: context.createdAt,
            completedAt: null,
            status: context.state === "PENDING" ? "PENDING" : "COMPLETED",
            conclusion: context.state,
          }
        : context;
    if (
      !job.name ||
      !Number.isSafeInteger(job.databaseId) ||
      job.startedAt === undefined ||
      job.completedAt === undefined
    )
      throw Error();
    if ((jobs.get(job.name)?.databaseId ?? -1) < job.databaseId)
      jobs.set(job.name, job);
  }
  return [...jobs.values()];
}
function stateOf(job: Job) {
  if (
    ["REQUESTED", "WAITING", "PENDING", "QUEUED", "IN_PROGRESS"].includes(
      job.status,
    )
  )
    return "pending";
  if (
    job.status !== "COMPLETED" ||
    !job.conclusion ||
    ![
      "SUCCESS",
      "SKIPPED",
      "NEUTRAL",
      "FAILURE",
      "CANCELLED",
      "TIMED_OUT",
      "ACTION_REQUIRED",
      "STALE",
      "STARTUP_FAILURE",
      "ERROR",
    ].includes(job.conclusion)
  )
    throw Error();
  return job.conclusion.toLowerCase();
}
const sections = [
  "Expected result",
  "Edge cases and failures",
  "Tests",
  "Reused work",
  "Scope",
  "Risk cases",
  "Acceptance",
  "Evidence",
];
export function readiness(
  pr: number,
  head: string,
  body: string,
  gh = (args: string[]) => command("gh", args),
) {
  const reasons: { code: string; message: string }[] = [];
  const block = (code: string, message: string) =>
    reasons.push({ code, message });
  const checks: {
    name: string;
    state: string;
    startedAt: string | null;
    completedAt: string | null;
  }[] = [];
  let codex = "pending",
    verdict = "INCOMPLETE";
  try {
    if (!Number.isSafeInteger(pr) || pr < 1 || !/^[a-f0-9]{40}$/.test(head))
      throw Error();
    if (
      !new RegExp("(?:#|/pull/|\\bPR\\s+)" + pr + "\\b", "i").test(body) ||
      !new RegExp("\\b" + head + "\\b", "i").test(body)
    )
      block("brief_identity", "PR or head");
    const parts = body.split(/^#{1,6}[ \t]+/m).slice(1);
    for (const section of sections)
      if (
        !parts.some(
          (p) =>
            p.slice(0, p.indexOf("\n")).trim().toLowerCase() ===
              section.toLowerCase() &&
            p.includes("\n") &&
            p.slice(p.indexOf("\n") + 1).trim(),
        )
      )
        block("brief_section", section);
    const pages = JSON.parse(
      gh([
        "api",
        "graphql",
        "--paginate",
        "--slurp",
        "-f",
        "query=" + query,
        "-F",
        "owner=harshanandak",
        "-F",
        "repo=forge",
        "-F",
        "pr=" + pr,
      ]),
    ) as {
      errors?: unknown;
      data: { repository: { pullRequest: Snapshot } };
    }[];
    const snapshot = pages[0]!.data.repository.pullRequest;
    const live = JSON.parse(
      gh([
        "pr",
        "view",
        String(pr),
        "--repo",
        "harshanandak/forge",
        "--json",
        "state,isDraft,headRefOid",
      ]),
    ) as Live;
    const reads = [snapshot, live];
    for (const item of reads) {
      if (
        !["OPEN", "CLOSED", "MERGED"].includes(item.state) ||
        typeof item.isDraft !== "boolean" ||
        !item.headRefOid
      )
        throw Error();
    }
    if (reads.some((item) => item.headRefOid !== head))
      block("head_changed", "Head changed");
    if (reads.some((item) => item.state !== "OPEN" || item.isDraft))
      block("pr_unavailable", "Closed or draft");
    let threadCount = 0;
    for (const [index, page] of pages.entries()) {
      const { reviewThreads, headRefOid } = page.data.repository.pullRequest;
      const more = index + 1 < pages.length;
      if (
        page.errors ||
        reviewThreads.pageInfo.hasNextPage !== more ||
        reviewThreads.totalCount !== snapshot.reviewThreads.totalCount
      )
        throw Error();
      if (headRefOid !== snapshot.headRefOid)
        block("head_changed", "Head changed");
      for (const thread of reviewThreads.nodes) {
        threadCount++;
        if (typeof thread.isResolved !== "boolean") throw Error();
        if (!thread.isResolved)
          block("open_thread", "Unresolved review thread");
      }
    }
    if (threadCount !== snapshot.reviewThreads.totalCount) throw Error();
    const commit = snapshot.commits.nodes[0]!.commit;
    if (commit.oid !== snapshot.headRefOid) throw Error();
    if (commit.oid !== head) return report("NOT_READY");
    const jobs = newest(
      commit.statusCheckRollup === null
        ? []
        : complete(commit.statusCheckRollup.contexts),
    );
    const pull = {
      number: pr,
      title: "",
      ...snapshot,
      headRefOid: head,
      comments: complete(snapshot.comments).toReversed(),
      reviews: complete(snapshot.reviews),
      statusCheckRollup: jobs.map(({ name, status, conclusion }) => ({
        name,
        status,
        conclusion: conclusion ?? "",
      })),
    };
    codex = codexState(
      snapshot,
      pull,
      commit.pushedDate ??
        jobs.flatMap((j) => (j.startedAt ? [j.startedAt] : [])).sort()[0] ??
        null,
    );
    if (codex === "pending" || codex === "findings")
      block("codex", "Codex " + codex);
    const required = new Set(["Lint and format", "Structure guards"]);
    for (const job of jobs)
      if (
        !job.name.includes("${{") &&
        /^Verify (?:affected \(ubuntu|\(ubuntu.*, tests, shard)/.test(job.name)
      )
        required.add(job.name);
    if (required.size === 2 && gateState(pull) !== "success")
      required.add("CI Gate");
    for (const job of jobs) {
      const { name, startedAt, completedAt } = job,
        state = stateOf(job);
      checks.push({ name, state, startedAt, completedAt });
      const needed = required.delete(name);
      if (!["pending", "success", "neutral", "skipped"].includes(state))
        block("check_failed", name);
      else if (needed && state !== "success") block("check_" + state, name);
    }
    for (const name of required) block("check_missing", name);
    verdict = reasons.length ? "NOT_READY" : "READY";
  } catch {
    block("incomplete", "Cannot verify GitHub data or arguments");
  }
  return report(verdict);
  function report(verdict: string) {
    return {
      schema: "forge.review-readiness/1",
      repo: "harshanandak/forge",
      pr,
      head,
      brief: { sha256: createHash("sha256").update(body).digest("hex") },
      codex,
      verdict,
      reasons,
      checks,
      checkedAt: new Date().toISOString(),
    };
  }
}
if (import.meta.main) {
  let pr = 0,
    head = "",
    body = "";
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: { head: { type: "string" }, brief: { type: "string" } },
    });
    if (
      positionals.length === 1 &&
      values.head &&
      /^[a-f0-9]{40}$/i.test(values.head)
    ) {
      pr = Number(positionals[0]);
      head = values.head.toLowerCase();
      if (values.brief && statSync(values.brief).isFile())
        body = readFileSync(values.brief, "utf8");
    }
  } catch {
    body = "";
  }
  const result = readiness(pr, head, body);
  console.log(JSON.stringify(result));
  process.exit(["READY", "NOT_READY", "INCOMPLETE"].indexOf(result.verdict));
}
