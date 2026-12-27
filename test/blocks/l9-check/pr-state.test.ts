import { expect, setDefaultTimeout, test } from "bun:test";
import entry from "../../../src/blocks/check/entry.cts";
import type { ProcessPort } from "../../../src/ports/process.ts";
import { checkCrypto } from "../../../src/blocks/check/support.ts";
import { planSpawn } from "../../../src/adapters/process/plan.ts";
import { refuse } from "../../../src/core/trust/index.ts";
import {
  ForgeFailure,
  validateForgeError,
} from "../../../src/contract/index.ts";

setDefaultTimeout(1000);
const head = "a".repeat(40);
const address = "https://github.com/org/repo/pull/7";
const identity = {
  url: address,
  number: 7,
  baseRepo: "org/repo",
  headRepo: "org/repo",
  branch: "feat/observe",
  head,
  state: "open",
  merged: false,
  draft: false,
};
const readsCheckRollup = (args: readonly string[]) =>
  args.some((arg) => arg.includes("statusCheckRollup"));
type Result = {
  pr: number;
  head: string;
  verdict: string;
  reasons: string[];
  news: string[];
  end: boolean;
  next: string;
  reviewRounds?: number;
  nextSteps?: string[];
};
function fixture(noRemote = false) {
  const pr = {
    headRefOid: head,
    state: "OPEN",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: "APPROVED",
    isDraft: false,
    url: "https://github.com/org/repo/pull/7",
  };
  const checks: {
    __typename: string;
    name: string;
    status: string;
    conclusion: string | null;
    isRequired: boolean;
    databaseId?: number;
    startedAt?: string | null;
    checkSuite?: {
      app?: { slug: string };
      workflowRun?: null | {
        event: string;
        workflow: { name: string; databaseId: number };
      };
    };
  }[] = [
    {
      __typename: "CheckRun",
      name: "test",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      isRequired: true,
      databaseId: 1,
    },
  ];
  const threads: { id: string; isResolved: boolean }[] = [];
  const remarks: {
    id: string;
    author: { login: string };
    createdAt: string;
  }[] = [];
  const commits: {
    sha: string;
    time: string;
    parents: string[];
    message: string;
  }[] = [];
  const reviews: { commit: string; time: string }[] = [];
  const inline: {
    id: string;
    author: string;
    time: string;
    commit?: string;
  }[] = [];
  const summaries: {
    commits?: string[];
    time: string;
    edits?: string[];
    status?: string[];
  }[] = [];
  const baseParents = new Set<string>();
  let corrupt = false,
    partial = false,
    reads = 0;
  let finalChange: Partial<typeof pr> = {};
  let urlRead = false;
  const checkHeads: string[] = [];
  let interveningHead = head;
  let overrideCheckHead = false;
  const identities: Array<Partial<typeof identity>> = [];
  const calls: Array<{
    args: readonly string[];
    env: Readonly<Record<string, string>>;
  }> = [];
  const process: ProcessPort = {
    capability: "forge.process/v1",
    resolve: (path) => ({ kind: "resolved", path }),
    run(_executable, args, options) {
      if (!urlRead) expect(options.env).toEqual({ PATH: "fixture" });
      calls.push({ args, env: options.env });
      expect(args.includes("--slurp") && args.includes("--jq")).toBe(false);
      planSpawn(
        "C:/fixture/gh.cmd",
        args,
        { SystemRoot: "C:/Windows" },
        "win32",
      );
      let value: unknown;
      if (args[1]?.toLowerCase() === "repos/org/repo/pulls/7") {
        value = { ...identity, ...identities.shift() };
      } else if (args[0] === "pr" && args[1] === "view") {
        reads++;
        if (args.includes("headRefOid,state")) {
          Object.assign(pr, finalChange);
          value = { headRefOid: pr.headRefOid, state: pr.state };
        } else {
          value = {
            head: pr.headRefOid,
            base: "b".repeat(40),
            baseName: "main",
            state: pr.state,
            mergeable: pr.mergeable,
            merge: pr.mergeStateStatus,
            review: pr.reviewDecision,
            draft: pr.isDraft,
            url: pr.url,
            remarks: remarks.map((remark) => ({
              id: remark.id,
              author: remark.author.login,
              time: remark.createdAt,
            })),
          };
          expect(args).toContain("--jq");
        }
      } else if (readsCheckRollup(args)) {
        const requested = args.find((arg) => arg.startsWith("head="))?.slice(5);
        const oid = overrideCheckHead
          ? interveningHead
          : (requested ?? interveningHead);
        checkHeads.push(oid);
        const nodes = interveningHead === oid ? checks : [];
        value = [
          {
            data: {
              repository: {
                object: {
                  oid,
                  statusCheckRollup: nodes.length
                    ? {
                        contexts: {
                          nodes,
                          totalCount: nodes.length,
                          pageInfo: { hasNextPage: false, endCursor: null },
                        },
                      }
                    : null,
                },
              },
            },
          },
        ];
      } else if (args[1] === "checks") {
        checkHeads.push(interveningHead);
        value = checks
          .filter((check) => !args.includes("--required") || check.isRequired)
          .map((check) => ({
            name: check.name,
            bucket:
              check.status === "IN_PROGRESS"
                ? "pending"
                : check.conclusion === "FAILURE"
                  ? "fail"
                  : "pass",
          }));
      } else if (args.some((arg) => arg.includes("commits(first:100")))
        value = [{ commits, more: false }];
      else if (args[1]?.includes("/compare/"))
        value = {
          status: baseParents.has(
            args[1].split("/compare/")[1]!.split("...")[0]!,
          )
            ? "ahead"
            : "diverged",
        };
      else if (args[1]?.includes("/reviews?")) value = reviews;
      else if (args[1]?.includes("/issues/")) value = summaries;
      else if (args[1]?.includes("/comments?")) value = inline;
      else if (args.some((arg) => arg.includes("comments(first:100")))
        value = {
          summaries: summaries.map((summary, index) => ({
            id: String(index),
            time: summary.time,
            edits: {
              times: summary.edits ?? [],
              status: summary.status ?? [],
              more: false,
              cursor: null,
            },
          })),
          more: false,
          cursor: null,
        };
      else if (args.some((arg) => arg.includes("reviewThreads")))
        value = [
          {
            viewer: "self",
            queued: false,
            ids: threads
              .filter((thread) => !thread.isResolved)
              .map((thread) => thread.id),
            more: false,
          },
        ];
      else value = [];
      if (corrupt && Array.isArray(value))
        value = [{ errors: [{ message: "denied" }] }];
      const empty =
        args[1] === "checks" && Array.isArray(value) && !value.length;
      const stream = {
        head: "",
        tail: "",
        encoding: "base64" as const,
        totalBytes: 0,
        digest: "",
        complete: false,
      };
      return Promise.resolve({
        stdout: empty
          ? ""
          : args[0] === "api" && Array.isArray(value)
            ? value.map((item) => JSON.stringify(item)).join("\n")
            : JSON.stringify(value),
        stderr: noRemote
          ? "no git remotes found"
          : empty
            ? `no ${args.includes("--required") ? "required " : ""}checks reported on the 'fixture' branch\n`
            : "",
        exitCode: noRemote || empty ? 1 : 0,
        signal: null,
        timedOut: false,
        truncated: false,
        durationMs: 1,
        ...(partial
          ? { outputEvidence: { stdout: stream, stderr: stream } }
          : {}),
      });
    },
  };
  const readInput = (input: unknown, cap = 2) =>
    (
      entry as unknown as Record<
        string,
        (args: unknown) => Promise<Result | null>
      >
    )["pr.state"]!({
      input,
      config: {
        timeoutMs: 1000,
        environment: ["PATH"],
        review: { rounds: cap },
      },
      signal: new AbortController().signal,
      deadline: Date.now() + 10000,
      services: {
        process,
        files: { root: "/fixture" },
        environment: {
          select: () =>
            urlRead
              ? {
                  PATH: "fixture",
                  gh_host: "enterprise.invalid",
                  Gh_Repo: "other/repo",
                }
              : { PATH: "fixture" },
        },
        crypto: checkCrypto,
      },
    });
  return {
    pr,
    checks,
    threads,
    remarks,
    commits,
    reviews,
    inline,
    summaries,
    baseParents,
    read: (since?: string, cap = 2) =>
      readInput({ pr: 7, ...(since ? { since } : {}) }, cap),
    readUrl: (pins: { head?: string; branch?: string } = {}, url = address) => {
      urlRead = true;
      return readInput({ url, ...pins });
    },
    calls,
    identities,
    checkHeads,
    interveneAtChecks: (oid: string, override = false) => {
      interveningHead = oid;
      overrideCheckHead = override;
    },
    corrupt: () => {
      corrupt = true;
    },
    views: () => reads,
    changeDuringRead: (change: Partial<typeof pr>) => {
      finalChange = change;
    },
    partial: () => {
      partial = true;
    },
  };
}
test("pr.state declares a callable shared read", () =>
  expect(Object.hasOwn(entry, "pr.state")).toBe(true));

test.each([false, true])(
  "URL-addressed PR state selects a queued rerun in either node order (reverse=%s)",
  async (reverse) => {
    const f = fixture();
    const older = {
      ...f.checks[0]!,
      startedAt: "2026-11-29T10:00:00Z",
      checkSuite: {
        app: { slug: "github-actions" },
        workflowRun: {
          event: "pull_request",
          workflow: { name: "CI", databaseId: 1 },
        },
      },
    };
    const newer = {
      ...older,
      databaseId: 2,
      status: "QUEUED",
      conclusion: null,
      startedAt: null,
    };
    f.checks.splice(0, 1, ...(reverse ? [newer, older] : [older, newer]));
    const result = await f.readUrl();
    expect(result).toMatchObject({ verdict: "waiting", end: false });
    expect(result?.news).not.toContain("required checks passed");
  },
);

test.each(["workflow", "app", "unknown"])(
  "URL-addressed PR state preserves a same-name failure across %s sources",
  async (source) => {
    const f = fixture();
    const older = { ...f.checks[0]!, conclusion: "FAILURE" };
    const newer = { ...f.checks[0]!, databaseId: 2 };
    if (source === "workflow") {
      const app = { slug: "github-actions" };
      const workflowRun = {
        event: "pull_request",
        workflow: { name: "CI", databaseId: 1 },
      };
      older.checkSuite = { app, workflowRun };
      newer.checkSuite = {
        app,
        workflowRun: {
          ...workflowRun,
          workflow: { ...workflowRun.workflow, databaseId: 2 },
        },
      };
    } else if (source === "app") {
      older.checkSuite = {
        app: { slug: "first-check-app" },
        workflowRun: null,
      };
      newer.checkSuite = {
        app: { slug: "second-check-app" },
        workflowRun: null,
      };
      newer.status = "QUEUED";
      newer.conclusion = null;
    }
    f.checks.splice(0, 1, older, newer);
    const result = await f.readUrl();
    expect(result).toMatchObject({
      verdict: "blocked",
      reasons: ["check failed: test"],
      end: false,
    });
    const query = f.calls
      .flatMap(({ args }) => args)
      .find((arg) => arg.includes("statusCheckRollup"));
    expect(query).toContain("app{slug}");
    expect(query).toContain("workflow{databaseId}");
  },
);

test.each(["STARTUP_FAILURE", "STALE"])(
  "URL-addressed PR state blocks on completed %s",
  async (conclusion) => {
    const f = fixture();
    Object.assign(f.checks[0]!, { conclusion, isRequired: false });
    const result = await f.readUrl();
    expect(result).toMatchObject({
      verdict: "blocked",
      reasons: ["check failed: test"],
      end: false,
    });
    expect(result?.news).toContain("check failed: test");
  },
);

test("URL-addressed PR state accepts casing differences in the owner and repository", async () => {
  const f = fixture();
  const result = await f.readUrl(
    { head, branch: identity.branch },
    "https://github.com/Org/REPO/pull/7",
  );
  expect(result).toMatchObject({ pr: 7, head, verdict: "ready", end: true });
  expect(result?.next.length).toBeGreaterThan(0);
});

test("URL-addressed PR state scopes every lookup to the named GitHub repository", async () => {
  const f = fixture();
  expect(await f.readUrl({ head, branch: identity.branch })).toMatchObject({
    pr: 7,
    head,
    verdict: "ready",
  });
  expect(
    f.calls.filter(({ args }) => args[1] === "repos/org/repo/pulls/7"),
  ).toHaveLength(2);
  for (const { args, env } of f.calls) {
    expect(env).toEqual({
      PATH: "fixture",
      GH_HOST: "github.com",
      GH_REPO: "org/repo",
    });
    if (args[0] === "pr") {
      expect(args[2]).toBe("7");
      expect(
        args.slice(args.indexOf("--repo"), args.indexOf("--repo") + 2),
      ).toEqual(["--repo", "github.com/org/repo"]);
    } else {
      expect(
        args.slice(args.indexOf("--hostname"), args.indexOf("--hostname") + 2),
      ).toEqual(["--hostname", "github.com"]);
      if (args[1] === "graphql") {
        for (const field of ["owner=org", "repo=repo", "n=7"])
          expect(args).toContain(field);
      } else expect(args[1]).toStartWith("repos/org/repo/");
    }
  }
});

test.each([
  [
    "foreign URL with the same head",
    { url: "https://github.com/other/repo/pull/7" },
  ],
  ["wrong number", { number: 8 }],
  ["wrong base repository", { baseRepo: "other/repo" }],
  ["forked head repository", { headRepo: "other/repo" }],
  ["wrong expected head", { head: "b".repeat(40) }],
  ["wrong expected branch", { branch: "feat/other" }],
  ["unknown state", { state: "invalid" }],
] as const)(
  "URL-addressed PR state stops before checks on %s",
  async (_label, change) => {
    const f = fixture();
    f.identities.push(change);
    await expect(
      f.readUrl({ head, branch: identity.branch }),
    ).rejects.toMatchObject({ code: "PR_IDENTITY_MISMATCH" });
    expect(f.calls.map(({ args }) => args[1])).toEqual([
      "repos/org/repo/pulls/7",
    ]);
  },
);

test("URL-addressed PR state rejects a redirected view with an unchanged head", async () => {
  const f = fixture();
  f.pr.url = "https://github.com/other/repo/pull/7";
  await expect(f.readUrl()).rejects.toMatchObject({
    code: "PR_IDENTITY_MISMATCH",
  });
  expect(f.calls.map(({ args }) => args[1])).toEqual([
    "repos/org/repo/pulls/7",
    "view",
  ]);
});

test("URL-addressed PR state keeps passing B checks off A during an A-to-B-to-A move", async () => {
  const f = fixture();
  f.interveneAtChecks("b".repeat(40));
  expect(await f.readUrl({ head, branch: identity.branch })).toMatchObject({
    head,
    verdict: "waiting",
    end: false,
    reasons: ["no checks reported"],
  });
  expect(f.checkHeads).toEqual([head]);
  expect(
    f.calls.filter(({ args }) => args[1] === "repos/org/repo/pulls/7"),
  ).toHaveLength(2);
});

test("URL-addressed PR state refuses check evidence that names a different commit", async () => {
  const f = fixture();
  const other = "b".repeat(40);
  f.interveneAtChecks(other, true);
  await expect(
    f.readUrl({ head, branch: identity.branch }),
  ).rejects.toMatchObject({ code: "PR_IDENTITY_MISMATCH" });
  expect(f.checkHeads).toEqual([other]);
});

test.each([
  ["repository", { baseRepo: "other/repo" }],
  ["branch", { branch: "feat/other" }],
  ["head", { head: "b".repeat(40) }],
] as const)(
  "URL-addressed PR state refuses %s drift before handing back observation",
  async (_label, change) => {
    const f = fixture();
    f.identities.push({}, change);
    await expect(
      f.readUrl({ head, branch: identity.branch }),
    ).rejects.toMatchObject({ code: "PR_IDENTITY_MISMATCH" });
    expect(
      f.calls.some(
        ({ args }) => args[1] === "checks" || readsCheckRollup(args),
      ),
    ).toBe(true);
    expect(f.calls.at(-1)?.args[1]).toBe("repos/org/repo/pulls/7");
  },
);

test.each([
  ["unpinned head", { head: "b".repeat(40) }, {}],
  ["unpinned branch", { branch: "feat/other" }, {}],
  ["pinned lifecycle", { state: "closed" }, { head, branch: identity.branch }],
  ["pinned draft", { draft: true }, { head, branch: identity.branch }],
] as const)(
  "URL-addressed PR state refuses %s drift with no cursor",
  async (_label, change, pins) => {
    const f = fixture();
    f.identities.push({}, change);
    await expect(f.readUrl(pins)).rejects.toMatchObject({
      code: "PR_IDENTITY_MISMATCH",
    });
    expect(f.calls.at(-1)?.args[1]).toBe("repos/org/repo/pulls/7");
    expect(f.identities).toHaveLength(0);
  },
);

function reviewHistory() {
  const f = fixture();
  for (let index = 0; index < 4; index++) {
    const sha = String(index + 1).repeat(40);
    f.commits.push({
      sha,
      time: `2026-10-27T${String(index * 2 + 10).padStart(2, "0")}:00:00Z`,
      parents: index ? [String(index).repeat(40)] : [],
      message: "fix: feedback",
    });
    if (index < 3)
      f.reviews.push({
        commit: sha,
        time: `2026-10-27T${index * 2 + 11}:00:00Z`,
      });
  }
  f.pr.headRefOid = f.commits[3]!.sha;
  return f;
}
test("completed review rounds add a redesign step only beyond the configured cap", async () => {
  const f = reviewHistory();
  const value = (await f.read())!;
  expect(value.reviewRounds).toBe(3);
  expect(value.nextSteps).toEqual([
    "Round 3 exceeds the review cap (2). Write a three-line threat model, then choose ship, simplify or park; do not patch the same design again.",
  ]);
  expect(value.verdict).toBe("ready");
  expect(value.next).toMatch(/^[A-Za-z0-9_-]+$/);
  expect((await f.read(undefined, 3))!.nextSteps).toBeUndefined();
  const changed = (await f.read(value.next, 3))!;
  expect(changed.reviewRounds).toBe(3);
  expect(changed.nextSteps).toBeUndefined();
  expect(await f.read(changed.next, 3)).toBeNull();
});
test("a reviewed current head, duplicate evidence and pre-review commits do not complete a round", async () => {
  const f = reviewHistory();
  f.reviews.splice(0, 3, {
    commit: f.pr.headRefOid,
    time: "2026-10-27T17:00:00Z",
  });
  expect((await f.read())!.reviewRounds).toBe(0);
  f.reviews.push({ commit: f.commits[0]!.sha, time: "2026-10-27T17:00:00Z" });
  expect((await f.read())!.reviewRounds).toBe(0);
  f.reviews.push({ commit: f.commits[0]!.sha, time: "2026-10-27T11:00:00Z" });
  f.inline.push({
    id: "inline",
    author: "other",
    commit: f.commits[0]!.sha,
    time: "2026-10-27T11:00:00Z",
  });
  expect((await f.read())!.reviewRounds).toBe(1);
  f.reviews.push({ ...f.reviews[2]! });
  expect((await f.read())!.reviewRounds).toBe(1);
  f.reviews.splice(0, f.reviews.length, {
    commit: f.commits[0]!.sha,
    time: "2026-10-27T13:00:00Z",
  });
  f.inline.length = 0;
  expect((await f.read())!.reviewRounds).toBe(1);
});
test("base-only merge after review is excluded by second-parent ancestry and update-branch message", async () => {
  for (const update of [false, true]) {
    const f = reviewHistory();
    f.reviews.length = 1;
    f.commits.splice(1, 3, {
      sha: f.pr.headRefOid,
      time: "2026-10-27T16:00:00Z",
      parents: [f.commits[0]!.sha, "b".repeat(40)],
      message: update ? "Merge branch 'main' into feature" : "Merge upstream",
    });
    if (!update) f.baseParents.add("b".repeat(40));
    expect((await f.read())!.reviewRounds).toBe(0);
  }
});
test("inline review findings and bot summaries complete distinct commit intervals", async () => {
  const f = reviewHistory();
  f.reviews.length = 0;
  f.inline.push({
    id: "inline",
    author: "other",
    commit: f.commits[0]!.sha,
    time: "2026-10-27T11:00:00Z",
  });
  f.summaries.push({
    commits: [f.commits[1]!.sha.slice(0, 8)],
    time: "2026-10-27T13:00:00Z",
  });
  expect((await f.read())!.reviewRounds).toBe(2);
});

test("edited-in-place review summaries preserve the completed round before a base-only merge", async () => {
  const f = fixture();
  f.commits.push(
    {
      sha: "719a3a0" + "1".repeat(33),
      time: "2026-10-28T21:58:00Z",
      parents: [],
      message: "fix: first",
    },
    {
      sha: "18a5727" + "2".repeat(33),
      time: "2026-10-28T22:11:00Z",
      parents: [],
      message: "fix: feedback",
    },
    {
      sha: head,
      time: "2026-10-28T22:14:00Z",
      parents: ["18a5727" + "2".repeat(33), "b".repeat(40)],
      message: "Merge branch 'main' into feature",
    },
  );
  f.summaries.push({
    commits: [],
    time: "2026-10-28T21:59:00Z",
    edits: ["2026-10-28T22:00:00Z", "2026-10-28T22:12:00Z"],
  });
  expect((await f.read())!.reviewRounds).toBe(1);
});

test("head movement omits the old head's count and redesign advice", async () => {
  const f = reviewHistory();
  f.changeDuringRead({ headRefOid: head });
  const value = (await f.read())!;
  expect(value).toMatchObject({
    verdict: "waiting",
    end: false,
    news: ["head moved"],
  });
  expect(value).not.toHaveProperty("reviewRounds");
  expect(value).not.toHaveProperty("nextSteps");
});

test("review intervals use sorted committer times and strictly exclude their boundaries", async () => {
  const f = reviewHistory();
  f.commits.reverse();
  expect((await f.read())!.reviewRounds).toBe(3);
  f.reviews.splice(0, f.reviews.length, {
    commit: "irrelevant",
    time: "2026-10-27T12:00:00Z",
  });
  expect((await f.read())!.reviewRounds).toBe(0);
  f.reviews[0]!.time = "2026-10-27T12:00:01Z";
  expect((await f.read())!.reviewRounds).toBe(1);
});

test("recorded PR 131 bot creation and edit events retain one round after the base merge", async () => {
  const f = fixture();
  f.commits.push(
    {
      sha: "719a3a0" + "1".repeat(33),
      time: "2026-10-28T21:59:21Z",
      parents: [],
      message: "fix: first",
    },
    {
      sha: "18a5727" + "2".repeat(33),
      time: "2026-10-28T22:11:56Z",
      parents: [],
      message: "fix: feedback",
    },
    {
      sha: head,
      time: "2026-10-28T22:15:00Z",
      parents: ["18a5727" + "2".repeat(33), "b".repeat(40)],
      message: "Merge branch 'main' into feature",
    },
  );
  f.summaries.push(
    {
      time: "2026-10-28T22:00:31Z",
      edits: [
        "2026-10-28T22:00:31Z",
        "2026-10-28T22:14:17Z",
        "2026-10-28T22:15:10Z",
      ],
    },
    {
      time: "2026-10-28T22:00:35Z",
      edits: [
        "2026-10-28T22:00:35Z",
        "2026-10-28T22:01:56Z",
        "2026-10-28T22:14:19Z",
        "2026-10-28T22:15:11Z",
        "2026-10-28T22:16:20Z",
      ],
    },
  );
  expect((await f.read())!.reviewRounds).toBe(1);
});

test("a confidently status-only edit also excludes its creation timestamp", async () => {
  const f = reviewHistory();
  f.reviews.length = 0;
  f.summaries.push({
    time: "2026-10-27T11:00:00Z",
    status: ["2026-10-27T11:00:00Z"],
  });
  expect((await f.read())!.reviewRounds).toBe(0);
  f.summaries[0]!.edits = ["2026-10-27T11:30:00Z"];
  expect((await f.read())!.reviewRounds).toBe(1);
});

test("R1 optional failure blocks despite required checks passing", async () => {
  const f = fixture();
  f.checks.push({
    __typename: "CheckRun",
    name: "optional",
    status: "COMPLETED",
    conclusion: "FAILURE",
    isRequired: false,
  });
  const value = (await f.read())!;
  expect(value.verdict).toBe("blocked");
  expect(value.reasons.some((reason) => reason.includes("optional"))).toBe(
    true,
  );
});
test("R1 passing announcement stays latched on a head through a failed rerun", async () => {
  const f = fixture(),
    first = (await f.read())!;
  f.checks[0]!.conclusion = "FAILURE";
  const failed = (await f.read(first.next))!;
  f.checks[0]!.conclusion = "SUCCESS";
  const restored = (await f.read(failed.next))!;
  expect(restored.news).not.toContain("required checks passed");
  f.pr.headRefOid = "b".repeat(40);
  expect((await f.read(restored.next))!.news).toContain(
    "required checks passed",
  );
});
test("UNKNOWN mergeability forgets a previous head's conflict", async () => {
  const f = fixture();
  f.pr.mergeable = "CONFLICTING";
  f.pr.mergeStateStatus = "DIRTY";
  const first = (await f.read())!;
  f.pr.headRefOid = "b".repeat(40);
  f.pr.mergeable = f.pr.mergeStateStatus = "UNKNOWN";
  expect((await f.read(first.next))!.reasons).not.toContain("conflicting");
});
test("R1 missing expected checks do not announce passing; empty CI explains waiting", async () => {
  const f = fixture();
  f.pr.mergeStateStatus = "BLOCKED";
  expect((await f.read())!.news).not.toContain("required checks passed");
  f.pr.mergeStateStatus = "CLEAN";
  f.checks.length = 0;
  expect(await f.read()).toMatchObject({
    verdict: "waiting",
    reasons: ["no checks reported"],
  });
});
test("ready is current head with complete green checks; unchanged cursor is quiet", async () => {
  const f = fixture(),
    first = (await f.read())!;
  expect(first).toMatchObject({ pr: 7, head, verdict: "ready", end: true });
  expect(first.news).toContain("required checks passed");
  expect(
    (
      JSON.parse(Buffer.from(first.next, "base64url").toString()) as {
        v: string;
      }
    ).v,
  ).toBe("f0afa7173801d37cdaa18156baa07af87f01b9b361103c65ca6074ee82e5fb61");
  expect(await f.read(first.next)).toBeNull();
});
test("failed checks arrive while another is pending; optional failures are news too", async () => {
  const f = fixture();
  f.checks[0]!.status = "IN_PROGRESS";
  f.checks[0]!.conclusion = "";
  const first = (await f.read())!;
  f.checks.push({
    __typename: "CheckRun",
    name: "optional",
    status: "COMPLETED",
    conclusion: "FAILURE",
    isRequired: false,
  });
  const next = (await f.read(first.next))!;
  expect(next.verdict).toBe("blocked");
  expect(next.news).toContain("check failed: optional");
  expect(await f.read(next.next)).toBeNull();
});
test("BLOCKED green and absent check evidence never become ready", async () => {
  const f = fixture();
  f.pr.mergeStateStatus = "BLOCKED";
  expect((await f.read())!.verdict).toBe("blocked");
  f.pr.mergeStateStatus = "CLEAN";
  f.checks.length = 0;
  expect((await f.read())!.verdict).toBe("waiting");
});
test("required failures and threads block while other checks are pending; resolution wakes ready", async () => {
  const f = fixture();
  f.checks.push({
    __typename: "CheckRun",
    name: "pending",
    status: "IN_PROGRESS",
    conclusion: "",
    isRequired: true,
  });
  f.checks[0]!.conclusion = "FAILURE";
  expect((await f.read())!.verdict).toBe("blocked");
  f.checks[0]!.conclusion = "SUCCESS";
  f.threads.push({ id: "thread", isResolved: false });
  expect((await f.read())!.verdict).toBe("blocked");
  f.checks.pop();
  const blocked = (await f.read())!;
  f.threads[0]!.isResolved = true;
  expect(await f.read(blocked.next)).toMatchObject({
    verdict: "ready",
    end: true,
    news: ["unresolved threads changed"],
  });
});
test("conflict UNKNOWN retains memory; threads, head and state changes wake", async () => {
  const f = fixture();
  f.pr.mergeable = "CONFLICTING";
  f.pr.mergeStateStatus = "DIRTY";
  const first = (await f.read())!;
  expect(first.news).toContain("conflicting");
  f.pr.mergeable = "UNKNOWN";
  f.pr.mergeStateStatus = "UNKNOWN";
  expect(await f.read(first.next)).toBeNull();
  f.threads.push({ id: "new", isResolved: false });
  expect((await f.read(first.next))!.news).toContain(
    "1 new unresolved threads",
  );
  f.pr.headRefOid = "b".repeat(40);
  const moved = (await f.read(first.next))!;
  expect(moved.news).toContain("head moved");
  expect(moved.reasons).not.toContain("conflicting");
  f.pr.state = "MERGED";
  expect(await f.read()).toMatchObject({ verdict: "gone", end: true });
});
test("remarks ignore viewer and preserve ids sharing one timestamp", async () => {
  const f = fixture(),
    time = "2026-10-27T10:00:00Z";
  f.remarks.push({ id: "1", author: { login: "other" }, createdAt: time });
  const first = (await f.read())!;
  f.remarks.push({ id: "2", author: { login: "self" }, createdAt: time });
  expect(await f.read(first.next)).toBeNull();
  f.remarks.push({ id: "3", author: { login: "other" }, createdAt: time });
  expect((await f.read(first.next))!.news).toContain("1 new remarks: other");
});
test("recheck head and state and reject incomplete reads without advancing a cursor", async () => {
  const first = fixture();
  await first.read();
  expect(first.views()).toBe(2);
  const f = fixture();
  f.corrupt();
  await expect(f.read()).rejects.toThrow();
  await expect(fixture().read("invalid")).rejects.toThrow();
});

test("cursor is safe through Windows command shims and preserves Unicode", async () => {
  const f = fixture();
  f.checks[0]!.name = "日本語😀";
  f.checks[0]!.conclusion = "FAILURE";
  const first = (await f.read())!;
  expect(first.next).toMatch(/^[A-Za-z0-9_-]+$/);
  expect(
    (
      JSON.parse(Buffer.from(first.next, "base64url").toString()) as {
        f: string[];
      }
    ).f,
  ).toEqual(["日本語😀"]);
  expect(await f.read(first.next)).toBeNull();
});
test("one thousand threads use one short set hash and count", async () => {
  const f = fixture();
  for (let index = 0; index < 1000; index++)
    f.threads.push({
      id: `${index}-${"long-thread-id".repeat(20)}`,
      isResolved: false,
    });
  const first = (await f.read())!;
  expect(first.next.length).toBeLessThan(1000);
  expect(await f.read(first.next)).toBeNull();
  f.threads.push({ id: "new-thread", isResolved: false });
  expect((await f.read(first.next))!.news).toEqual([
    "1 new unresolved threads",
  ]);
  f.threads[0]!.id = "replacement";
  expect((await f.read(first.next))!.news).toEqual([
    "1 new unresolved threads",
  ]);
  const increased = (await f.read(first.next))!;
  f.threads[1]!.id = "another-replacement";
  expect((await f.read(increased.next))!.news).toEqual([
    "unresolved threads changed",
  ]);
});

for (const change of [{ headRefOid: "b".repeat(40) }, { state: "CLOSED" }])
  test(`racing ${Object.keys(change)[0]} never ends or latches stale evidence`, async () => {
    const f = fixture();
    f.changeDuringRead(change);
    const raced = (await f.read())!;
    expect(raced).toMatchObject({
      verdict: "waiting",
      end: false,
      news: [change.state ? "state changed" : "head moved"],
    });
    const stable = (await f.read(raced.next))!;
    expect(stable.news).toContain("required checks passed");
    expect(stable.verdict).toBe(change.state ? "gone" : "ready");
    expect(await f.read(stable.next)).toBeNull();
  });
test("no required checks reported falls back to the all-check green set", async () => {
  const f = fixture();
  f.checks[0]!.isRequired = false;
  expect(await f.read()).toMatchObject({ verdict: "ready" });
});
test("metadata projections use compatible paginated GitHub CLI flags", async () => {
  expect(await fixture().read()).toMatchObject({ verdict: "ready" });
});
test("incomplete process evidence is never accepted as a complete read", async () => {
  const f = fixture();
  f.partial();
  await expect(f.read()).rejects.toThrow();
});

test("racing reads preserve verified news but never advance same-time remark IDs", async () => {
  const f = fixture();
  const time = "2026-10-27T10:00:00Z";
  f.remarks.push({ id: "1", author: { login: "other" }, createdAt: time });
  const first = (await f.read())!;
  f.remarks.push({ id: "2", author: { login: "other" }, createdAt: time });
  f.changeDuringRead({ state: "CLOSED" });
  const raced = (await f.read(first.next))!;
  expect(raced.news).toEqual(["state changed"]);
  const stable = (await f.read(raced.next))!;
  expect(stable.news).toEqual(["1 new remarks: other"]);
  expect(stable.verdict).toBe("gone");
  expect(await f.read(stable.next)).toBeNull();
});

test("pr.state passes token aliases and strips enterprise names on cross-repository github.com reads", async () => {
  const ghNames = [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
    "GH_CONFIG_DIR",
    "XDG_CONFIG_HOME",
  ] as const;
  const cases: ReadonlyArray<{
    readonly input: Record<string, unknown>;
    readonly source: Record<string, string>;
    readonly expected: Record<string, string>;
    readonly forbidden?: readonly string[];
  }> = [
    {
      input: { pr: 7 },
      source: { PATH: "fixture", GH_CONFIG_DIR: "gh", XDG_CONFIG_HOME: "xdg" },
      expected: { GH_CONFIG_DIR: "gh", XDG_CONFIG_HOME: "xdg" },
    },
    {
      input: { url: address },
      source: { PATH: "fixture", GH_CONFIG_DIR: "gh", XDG_CONFIG_HOME: "xdg" },
      expected: { GH_CONFIG_DIR: "gh", XDG_CONFIG_HOME: "xdg" },
    },
    {
      input: { pr: 7 },
      source: { PATH: "fixture", GITHUB_TOKEN: "placeholder-github-token" },
      expected: { GITHUB_TOKEN: "placeholder-github-token" },
    },
    {
      input: { pr: 7 },
      source: {
        PATH: "fixture",
        GITHUB_ENTERPRISE_TOKEN: "placeholder-enterprise-token",
      },
      expected: { GITHUB_ENTERPRISE_TOKEN: "placeholder-enterprise-token" },
    },
    {
      input: { pr: 7 },
      source: { PATH: "fixture" },
      expected: {},
    },
    {
      input: { url: address },
      source: {
        PATH: "fixture",
        GITHUB_TOKEN: "placeholder-github-token",
        GH_ENTERPRISE_TOKEN: "placeholder-gh-enterprise-token",
        GITHUB_ENTERPRISE_TOKEN: "placeholder-github-enterprise-token",
      },
      expected: { GITHUB_TOKEN: "placeholder-github-token" },
      forbidden: ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"],
    },
    {
      input: { url: address },
      source: {
        PATH: "fixture",
        GH_ENTERPRISE_TOKEN: "placeholder-gh-enterprise-token",
        GITHUB_ENTERPRISE_TOKEN: "placeholder-github-enterprise-token",
      },
      expected: {},
      forbidden: ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"],
    },
  ];
  const handler = (
    entry as unknown as Record<
      string,
      (args: unknown) => Promise<Result | null>
    >
  )["pr.state"]!;
  for (const row of cases) {
    const selectedNames: string[][] = [];
    const seenEnvs: Array<Readonly<Record<string, string>>> = [];
    const process: ProcessPort = {
      capability: "forge.process/v1",
      resolve: (path) => ({ kind: "resolved", path }),
      run(_executable, _args, options) {
        seenEnvs.push(options.env);
        return Promise.resolve({
          exitCode: 1,
          signal: null,
          stdout: "",
          stderr: "",
          timedOut: false,
          truncated: false,
          durationMs: 1,
        });
      },
    };
    await handler({
      input: row.input,
      config: { timeoutMs: 1000, environment: ["PATH"], review: { rounds: 2 } },
      signal: new AbortController().signal,
      deadline: Date.now() + 10000,
      services: {
        process,
        files: { root: "/fixture" },
        environment: {
          select(names: readonly string[]) {
            selectedNames.push([...names]);
            return Object.fromEntries(
              names
                .filter((name) => name in row.source)
                .map((name) => [name, row.source[name]!]),
            );
          },
        },
        crypto: checkCrypto,
      },
    }).catch(() => undefined);
    expect(seenEnvs.length).toBeGreaterThan(0);
    for (const name of row.forbidden ?? []) {
      for (const names of selectedNames) expect(names).not.toContain(name);
    }
    for (const env of seenEnvs) {
      for (const name of ghNames) {
        if (name in row.expected) expect(env[name]).toBe(row.expected[name]);
        else expect(name in env).toBe(false);
      }
    }
  }
}, 5000);

async function expectInvalidSince(
  read: (since?: string) => Promise<Result | null>,
  since: string,
) {
  const had = Object.hasOwn(globalThis, "fail");
  const previous: unknown = Reflect.get(globalThis, "fail");
  Reflect.set(globalThis, "fail", refuse);
  try {
    let caught: unknown;
    try {
      await read(since);
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      error: { code: "INPUT_INVALID", retry: "never" },
    });
    const message = caught instanceof Error ? caught.message : String(caught);
    expect(message).toContain("without since");
    expect(message).not.toContain(since);
  } finally {
    if (had) Reflect.set(globalThis, "fail", previous);
    else Reflect.deleteProperty(globalThis, "fail");
  }
}

test.each([
  ["single character", "x"],
  [
    "valid base64url non-JSON",
    Buffer.from("not-json-marker").toString("base64url"),
  ],
  ["JSON null", Buffer.from("null").toString("base64url")],
  ["JSON empty object", Buffer.from("{}").toString("base64url")],
  ["JSON number", Buffer.from("1").toString("base64url")],
  ["JSON array", Buffer.from("[]").toString("base64url")],
] as const)(
  "malformed since token (%s) returns INPUT_INVALID before any gh call",
  async (_label, token) => {
    const f = fixture();
    await expectInvalidSince(f.read, token);
    expect(f.calls).toHaveLength(0);
  },
);

test("foreign PR since token returns INPUT_INVALID and a valid cursor still works", async () => {
  const f = fixture();
  const valid = (await f.read())!;
  const decoded = JSON.parse(
    Buffer.from(valid.next, "base64url").toString(),
  ) as Record<string, unknown>;
  const foreign = Buffer.from(
    JSON.stringify({
      ...decoded,
      r: checkCrypto.sha256(
        JSON.stringify("https://github.com/org/repo/pull/8"),
      ),
    }),
  ).toString("base64url");
  await expectInvalidSince(f.read, foreign);
  expect(await f.read(valid.next)).toBeNull();
});

test("pr.state without a remote gives setup and URL commands", async () => {
  const had = Object.hasOwn(globalThis, "fail");
  const previous: unknown = Reflect.get(globalThis, "fail");
  Reflect.set(globalThis, "fail", refuse);
  try {
    let caught: unknown;
    try {
      await fixture(true).read();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ForgeFailure);
    const error = (caught as ForgeFailure).error;
    const checked = validateForgeError(error);
    expect(checked.ok, JSON.stringify(checked)).toBe(true);
    expect(error).toEqual({
      code: "INPUT_INVALID",
      message: "This project has no Git remote.",
      repair:
        "Run git remote add origin <repository-url> or use forge pr state --url https://github.com/OWNER/REPO/pull/7",
      retry: "never",
    });
  } finally {
    if (had) Reflect.set(globalThis, "fail", previous);
    else Reflect.deleteProperty(globalThis, "fail");
  }
}, 5000);
