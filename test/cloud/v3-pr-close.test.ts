import { timingSafeEqual } from "node:crypto";
import {
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import { canonicalJson, digestValue } from "../../src/core/config/pointer.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { newestDelivery } from "../../cloud/src/v3-reads.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { readV3Value } from "../../cloud/src/v3-store.ts";
import {
  guardFixture,
  newKey,
  portableOf,
  portableUpload,
  probe,
  recovered,
} from "./v3-project.fixture.ts";
import { at, head, merge, tip } from "./merge-evidence.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

setDefaultTimeout(30_000);

const time = Date.parse("2026-11-20T12:00:00.000Z");
const mergePolicy = {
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
let privateKey = "";
const env = {
  FORGE_CLOUD_PROJECT: "a",
  FORGE_CLOUD_ID_PREFIX: "forge",
  GITHUB_REPOSITORY: "acme/forge",
  GITHUB_REPOSITORY_ID: "42",
  GITHUB_APP_ID: "11",
  GITHUB_APP_INSTALLATION_ID: "22",
  GITHUB_MERGE_POLICY: JSON.stringify(mergePolicy),
  ADMIN_TOKEN: newKey(),
};
const actor = { kind: "agent", id: "fixture" } as const;
const session = { id: "fixture" } as const;
const held = { actor, session, leaseGeneration: 1 } as const;
const pullUrl = "https://github.com/acme/forge/pull/490";

type Fixture = ReturnType<typeof guardFixture>;
type Answer = { status: number; text: string };
type Token = { id: string; token: string };
type Json = Record<string, unknown>;
type Backend = Awaited<ReturnType<typeof open>>;

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign"],
  );
  const bytes = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", pair.privateKey),
  );
  privateKey = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...bytes))}\n-----END PRIVATE KEY-----`;
});
beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

const bodyOf = (answer: Answer) => JSON.parse(answer.text) as Json;
const errorOf = (answer: Answer) =>
  bodyOf(answer).error as { code?: string; message?: string } | undefined;
const resultOf = (answer: Answer) => bodyOf(answer).result as Json;
const bearer = (token: Token) => ({ authorization: `Bearer ${token.token}` });

async function issue(
  f: Fixture,
  device = "laptop",
  session = "fixture",
): Promise<Token> {
  const reply = await f.send("devices", {
    device,
    session,
    ttlMs: 3_600_000,
  });
  expect(reply.status).toBe(200);
  return (reply.body as { value: Token }).value;
}

async function open(kind: "v2" | "v3" = "v3") {
  const f = guardFixture({ ...env, GITHUB_APP_PRIVATE_KEY: privateKey });
  if (kind === "v2") f.restart(false);
  else expect((await f.send(probe, {})).status).toBe(200);
  const token = await issue(f);
  const run = (body: object): Promise<Answer> =>
    f.sendText("command", body, bearer(token));
  const restart = () => f.restart(kind === "v3");
  return { kind, f, token, run, restart };
}

const create = {
  op: "issue.create",
  requestId: "create",
  input: { title: "Before" },
  context: { actor },
};
const claim = {
  op: "issue.claim",
  requestId: "claim",
  input: { id: "forge-1", ttlSeconds: 60 },
  context: { actor, session },
};
const link = (requestId: string, url = pullUrl) => ({
  op: "issue.link",
  requestId,
  input: { id: "forge-1", relation: "delivers", url },
  context: held,
});
const update = (requestId: string) => ({
  op: "issue.update",
  requestId,
  input: { id: "forge-1", expectRevision: 1, title: "After" },
  context: held,
});
const release = (requestId: string) => ({
  op: "issue.release",
  requestId,
  input: { id: "forge-1" },
  context: held,
});
const close = (
  requestId: string,
  input: object = { id: "forge-1", pr: 490 },
) => ({
  op: "issue.close",
  requestId,
  input,
  context: held,
});
const show = (requestId = "show") => ({
  op: "issue.show",
  requestId,
  input: { id: "forge-1" },
  context: { actor },
});

const commitCount = ({ db }: Fixture) =>
  db
    .query<{ n: number }, []>("SELECT count(*) AS n FROM cloud_v3_commits")
    .get()!.n;

type GithubState = {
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

function github(state: Partial<GithubState> = {}) {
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
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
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
          expires_at: new Date(time + 3_600_000).toISOString(),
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
  }) as typeof fetch;
  return {
    state: current,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

async function ready(kind: "v2" | "v3" = "v3", links = 1) {
  const backend = await open(kind);
  expect((await backend.run(create)).status).toBe(200);
  expect((await backend.run(claim)).status).toBe(200);
  for (const n of Array.from({ length: links }, (_, n) => n + 1))
    expect((await backend.run(link(`link-${n}`))).status).toBe(200);
  return backend;
}

async function expectSameRefusal(name: string, state: Partial<GithubState>) {
  const [v2, v3] = [await ready("v2"), await ready("v3")];
  using _v2 = v2.f.db;
  using _v3 = v3.f.db;
  const double = github(state);
  try {
    const before = commitCount(v3.f);
    const expected = await v2.run(close(`refusal-${name}`));
    const actual = await v3.run(close(`refusal-${name}`));
    expect([actual.status, errorOf(actual)]).toEqual([
      expected.status,
      errorOf(expected),
    ]);
    expect(commitCount(v3.f)).toBe(before);
  } finally {
    double.restore();
  }
}

for (const [name, state] of [
  ["not-merged", { behindTarget: true }],
  ["pending", { pending: true }],
  ["head-mismatch", { headMismatch: true }],
  ["bad-evidence", { failingCheck: true }],
  ["open-pr", { prState: "open" }],
] as const)
  test(`v3 PR close matches the v2 refusal for ${name}`, async () => {
    await expectSameRefusal(name, state);
  });

test("a credential-carrying request id is refused like v2 before any GitHub read", async () => {
  const [v2, v3] = [await ready("v2"), await ready("v3")];
  using _v2 = v2.f.db;
  using _v3 = v3.f.db;
  const double = github();
  try {
    const before = commitCount(v3.f);
    const expected = await v2.run(close("fct_leak"));
    const calls = double.state.calls.length;
    const actual = await v3.run(close("fct_leak"));
    expect([actual.status, errorOf(actual)]).toEqual([
      expected.status,
      errorOf(expected),
    ]);
    expect(errorOf(actual)?.code).toBe("INPUT_INVALID");
    expect(double.state.calls.length).toBe(calls);
    expect(commitCount(v3.f)).toBe(before);
  } finally {
    double.restore();
  }
});

test("an unrecorded pending refusal leaves no frame and the same request id observes again", async () => {
  const backend = await ready();
  using _db = backend.f.db;
  const double = github({ pending: true });
  try {
    const before = commitCount(backend.f);
    const call = close("pending-close");
    const refused = await backend.run(call);
    expect([refused.status, errorOf(refused)?.code]).toEqual([
      503,
      "UNAVAILABLE",
    ]);
    expect(commitCount(backend.f)).toBe(before);
    double.state.pending = false;
    const closed = await backend.run(call);
    expect(closed.status).toBe(200);
    expect(commitCount(backend.f)).toBe(before + 1);
  } finally {
    double.restore();
  }
});

test("a newest delivery for another PR refuses delivery mismatch before any GitHub read", async () => {
  const backend = await ready();
  using _db = backend.f.db;
  expect(
    (
      await backend.run(
        link("link-491", "https://github.com/acme/forge/pull/491"),
      )
    ).status,
  ).toBe(200);
  const double = github();
  try {
    const before = commitCount(backend.f);
    const reply = await backend.run(close("delivery-mismatch"));
    expect(reply.status).toBe(400);
    expect(errorOf(reply) as Json).toEqual({
      code: "INPUT_INVALID",
      message: "Newest delivery must name the admitted repository and PR",
      retry: "never",
      reasonId: "receipt.delivery_mismatch",
    });
    expect(double.state.calls).toHaveLength(0);
    expect(commitCount(backend.f)).toBe(before);
  } finally {
    double.restore();
  }
});

test("an open unmerged PR refuses INPUT_CONFLICT unrecorded like v2 and a retry after merge succeeds", async () => {
  const backend = await ready();
  using _db = backend.f.db;
  const double = github({ prState: "open" });
  try {
    const before = commitCount(backend.f);
    const call = close("open-close");
    const refused = await backend.run(call);
    expect([refused.status, errorOf(refused)?.code]).toEqual([
      409,
      "INPUT_CONFLICT",
    ]);
    expect(commitCount(backend.f)).toBe(before);
    double.state.prState = "merged";
    const closed = await backend.run(call);
    expect(closed.status).toBe(200);
    expect(commitCount(backend.f)).toBe(before + 1);
  } finally {
    double.restore();
  }
});

for (const [prState, detail, reasonId] of [
  ["open", "it is open", "receipt.pr_open"],
  ["closed", "it was closed without merging", "receipt.pr_closed_unmerged"],
] as const)
  test(`issue.close with a ${prState} unmerged PR refuses INPUT_CONFLICT with no state change or receipt`, async () => {
    const backend = await ready();
    using _db = backend.f.db;
    const beforeShow = resultOf(await backend.run(show("show-before")));
    const beforeCommits = commitCount(backend.f);
    const double = github({ prState });
    try {
      const reply = await backend.run(close(`unmerged-${prState}`));
      expect(reply.status).toBe(409);
      expect(errorOf(reply) as Json).toEqual({
        code: "INPUT_CONFLICT",
        message: `Pull request #490 is not merged (${detail})`,
        retry: "never",
        reasonId,
      });
      expect(commitCount(backend.f)).toBe(beforeCommits);
      const afterShow = resultOf(await backend.run(show("show-after")));
      expect(afterShow).toMatchObject({
        id: "forge-1",
        status: "open",
        revision: beforeShow.revision,
      });
      expect(afterShow).not.toHaveProperty("receipt");
      const db = writableStore(backend.f.storage);
      const image = recovered(db, backend.f.seal());
      expect(readV3Value(db, image, "evidence", "work-1")).toBeUndefined();
    } finally {
      double.restore();
    }
  });

test("a merged PR closes with a deterministic receipt id, the v2 show shape and byte-identical replay", async () => {
  const backend = await ready();
  using _db = backend.f.db;
  const double = github();
  try {
    const call = close("merged-close");
    const first = await backend.run(call);
    expect(first.status).toBe(200);
    const closed = resultOf(first);
    expect(closed).toMatchObject({ id: "forge-1", status: "closed" });
    expect(typeof closed.receipt).toBe("string");
    expect(closed).not.toHaveProperty("withoutReceipt");
    const frame = JSON.parse(
      backend.f.db
        .query<{ body: string }, []>(
          "SELECT body FROM cloud_v3_commits ORDER BY sequence DESC LIMIT 1",
        )
        .get()!.body,
    ) as Json;
    const outcome = frame.outcome as Json;
    const receiptDigest = digestValue([
      "forge/v3/receipt/1",
      "forge",
      "work-1",
      outcome.id,
    ]).slice(7, 39);
    expect(closed.receipt).toBe(
      `${receiptDigest.slice(0, 8)}-${receiptDigest.slice(8, 12)}-${receiptDigest.slice(12, 16)}-${receiptDigest.slice(16, 20)}-${receiptDigest.slice(20)}`,
    );
    const db = writableStore(backend.f.storage);
    const image = recovered(db, backend.f.seal());
    const evidence = readV3Value(db, image, "evidence", "work-1") as Json;
    expect(evidence.id).toBe(closed.receipt);
    expect(evidence.origin).toBe("verified");
    expect((evidence.candidate as Json).binding).toMatchObject({
      issueId: "work-1",
      linkKey: "link:work-1:1",
      linkRevision: 1,
      prNumber: 490,
    });
    const shown = await backend.run(show());
    expect(resultOf(shown).receipt).toBe(closed.receipt);
    const calls = double.state.calls.length;
    const before = commitCount(backend.f);
    expect(await backend.run(call)).toEqual(first);
    expect(commitCount(backend.f)).toBe(before);
    expect(double.state.calls.length).toBe(calls);
  } finally {
    double.restore();
  }
});

test("a recorded close refusal replays without a GitHub read", async () => {
  const backend = await open();
  using _db = backend.f.db;
  const call = close("recorded-refusal");
  const first = await backend.run(call);
  expect([first.status, errorOf(first)?.code]).toEqual([404, "NOT_FOUND"]);
  expect((await backend.run(create)).status).toBe(200);
  expect((await backend.run(claim)).status).toBe(200);
  expect((await backend.run(link("link-1"))).status).toBe(200);
  const before = commitCount(backend.f);
  const double = github();
  try {
    const replayed = await backend.run(call);
    expect(replayed).toEqual(first);
    expect(double.state.calls).toHaveLength(0);
    expect(commitCount(backend.f)).toBe(before);
  } finally {
    double.restore();
  }
});

async function raceDuringFirstPull(
  mutate: (backend: Backend) => Promise<void> | void,
) {
  const backend = await ready();
  const double = github({
    onFirstPull: () => mutate(backend),
  });
  try {
    const before = commitCount(backend.f);
    const reply = await backend.run(close("raced-close"));
    return { backend, reply, before };
  } finally {
    double.restore();
  }
}

test("a delivery link replaced during evidence verification is an unrecorded conflict", async () => {
  const { backend, reply, before } = await raceDuringFirstPull(
    async (backend) => {
      await backend.run(
        link("replacement", "https://github.com/acme/forge/pull/491"),
      );
    },
  );
  using _db = backend.f.db;
  expect([reply.status, errorOf(reply)?.code]).toEqual([409, "INPUT_CONFLICT"]);
  expect(commitCount(backend.f)).toBe(before + 1);
});

test("a merge policy changed during evidence verification is an unrecorded conflict", async () => {
  const { backend, reply, before } = await raceDuringFirstPull((backend) => {
    backend.f.env.GITHUB_MERGE_POLICY = JSON.stringify({
      ...mergePolicy,
      version: "2",
    });
  });
  using _db = backend.f.db;
  expect([reply.status, errorOf(reply)?.code]).toEqual([409, "INPUT_CONFLICT"]);
  expect(commitCount(backend.f)).toBe(before);
});

test("a stale closeRevision refuses REVISION_CONFLICT without a frame", async () => {
  const backend = await ready();
  using _db = backend.f.db;
  expect((await backend.run(update("update-before-close"))).status).toBe(200);
  const before = commitCount(backend.f);
  const reply = await backend.run({
    ...close("stale-close"),
    closeRevision: 1,
  });
  expect([reply.status, errorOf(reply)?.code]).toEqual([
    409,
    "REVISION_CONFLICT",
  ]);
  expect(commitCount(backend.f)).toBe(before);
});

test("a lease released during evidence verification refuses the close without a close frame", async () => {
  let releaseStatus = 0;
  const { backend, reply, before } = await raceDuringFirstPull(
    async (backend) => {
      releaseStatus = (await backend.run(release("release-during-close")))
        .status;
    },
  );
  using _db = backend.f.db;
  expect(releaseStatus).toBe(200);
  expect([reply.status, errorOf(reply)?.code]).toEqual([409, "LEASE_STALE"]);
  const shown = await backend.run(show());
  expect(resultOf(shown).status).toBe("open");
  expect(commitCount(backend.f)).toBe(before + 1);
  const frame = JSON.parse(
    backend.f.db
      .query<{ body: string }, []>(
        "SELECT body FROM cloud_v3_commits ORDER BY sequence DESC LIMIT 1",
      )
      .get()!.body,
  ) as Json;
  expect(frame.operation).toBe("issue.release");
});

test("a lease expiring during evidence verification refuses the close without a frame", async () => {
  const backend = await ready();
  using _db = backend.f.db;
  setSystemTime(time + 55_000);
  const double = github({
    onFirstPull: () => {
      setSystemTime(time + 61_000);
    },
  });
  try {
    const before = commitCount(backend.f);
    const reply = await backend.run(close("expiring-close"));
    expect([reply.status, errorOf(reply)?.code]).toEqual([409, "LEASE_STALE"]);
    const shown = await backend.run(show());
    expect(resultOf(shown).status).toBe("open");
    expect(commitCount(backend.f)).toBe(before);
  } finally {
    double.restore();
  }
});

test("a token revoked during evidence verification is refused before the commit", async () => {
  const { backend, reply, before } = await raceDuringFirstPull(
    async (backend) => {
      await backend.f.send("revoke", { id: backend.token.id });
    },
  );
  using _db = backend.f.db;
  expect([reply.status, errorOf(reply)?.code]).toEqual([401, "AUTH_REVOKED"]);
  const observer = await issue(backend.f, "observer", "observer");
  const shown = await backend.f.sendText("command", show(), bearer(observer));
  expect(resultOf(shown).status).toBe("open");
  expect(commitCount(backend.f)).toBe(before + 1);
  const frame = JSON.parse(
    backend.f.db
      .query<{ body: string }, []>(
        "SELECT body FROM cloud_v3_commits ORDER BY sequence DESC LIMIT 1",
      )
      .get()!.body,
  ) as Json;
  expect(frame.operation).toBe("lease.release");
});

async function drainCheckpoint(f: Fixture) {
  let more = true;
  while (more) {
    const reply = await f.send(`${probe}/checkpoint`, {});
    expect(reply.status).toBe(200);
    more = (reply.body as { value: { more: boolean } }).value.more;
  }
}

async function closeForRecovery(links = 2) {
  const backend = await ready("v3", links);
  const double = github();
  try {
    const call = close("recovery-close");
    const first = await backend.run(call);
    expect(first.status).toBe(200);
    return { backend, call, first };
  } finally {
    double.restore();
  }
}

test("the evidence frame survives fold, checkpoint, cold restart and portable restore", async () => {
  const { backend, call, first } = await closeForRecovery(1);
  using _source = backend.f.db;
  await drainCheckpoint(backend.f);
  backend.restart();
  expect(await backend.run(call)).toEqual(first);
  const portable = portableOf(backend.f);
  const target = guardFixture({ ...env, GITHUB_APP_PRIVATE_KEY: privateKey });
  using _target = target.db;
  const upload = portableUpload(target, portable);
  for (const page of portable.pages.keys())
    expect((await upload(page)).status).toBe(200);
  target.restart();
  const db = writableStore(target.storage);
  const image = recovered(db, target.seal());
  expect(readV3Value(db, image, "record", "r1")).toMatchObject({
    status: "closed",
    receipt: resultOf(first).receipt,
  });
  expect(readV3Value(db, image, "evidence", "work-1")).toMatchObject({
    id: resultOf(first).receipt,
    origin: "verified",
  });
});

test("a merged close reason survives checkpoint, restart and byte-identical replay", async () => {
  const backend = await ready();
  using _db = backend.f.db;
  const double = github();
  try {
    const call = close("reason-close", {
      id: "forge-1",
      pr: 490,
      reason: "done",
    });
    const first = await backend.run(call);
    expect(first.status).toBe(200);
    await drainCheckpoint(backend.f);
    backend.restart();
    expect(await backend.run(call)).toEqual(first);
    const db = writableStore(backend.f.storage);
    const image = recovered(db, backend.f.seal());
    expect(readV3Value(db, image, "record", "r1")).toMatchObject({
      status: "closed",
      closeReason: "done",
    });
    const shown = await backend.run(show("show-reason"));
    expect(resultOf(shown)).toMatchObject({
      id: "forge-1",
      status: "closed",
    });
  } finally {
    double.restore();
  }
});

function tamper(f: Fixture, sequence: number, edit: (frame: Json) => void) {
  const row = f.db
    .query<{ body: string }, [number]>(
      "SELECT body FROM cloud_v3_commits WHERE sequence=?",
    )
    .get(sequence)!;
  const frame = JSON.parse(row.body) as Json;
  edit(frame);
  const body = canonicalJson(frame);
  f.db.run("UPDATE cloud_v3_commits SET body=?, mac=? WHERE sequence=?", [
    body,
    f.sign(sequence, body),
    sequence,
  ]);
}

for (const [name, edit] of [
  [
    "wrong receipt id",
    (frame: Json) => {
      (frame.evidence as Json).id = "00000000-0000-0000-0000-000000000000";
    },
  ],
  [
    "binding for another issue",
    (frame: Json) => {
      const evidence = frame.evidence as Json;
      const candidate = evidence.candidate as Json;
      candidate.binding = {
        ...(candidate.binding as Json),
        issueId: "work-99",
      };
    },
  ],
  [
    "an older delivery link",
    (frame: Json) => {
      const evidence = frame.evidence as Json;
      const candidate = evidence.candidate as Json;
      candidate.binding = {
        ...(candidate.binding as Json),
        linkKey: "link:work-1:1",
      };
    },
  ],
  [
    "imported origin",
    (frame: Json) => {
      (frame.evidence as Json).origin = "imported";
    },
  ],
  [
    "a future delivery link revision",
    (frame: Json) => {
      const evidence = frame.evidence as Json;
      const candidate = evidence.candidate as Json;
      candidate.binding = {
        ...(candidate.binding as Json),
        linkRevision: 99,
      };
    },
  ],
  [
    "a PR number the newest delivery does not name",
    (frame: Json) => {
      const evidence = frame.evidence as Json;
      const candidate = evidence.candidate as Json;
      candidate.binding = {
        ...(candidate.binding as Json),
        prNumber: 491,
      };
      candidate.finalPr = {
        ...(candidate.finalPr as Json),
        number: 491,
      };
    },
  ],
] as const)
  test(`recovery refuses a re-signed evidence close with ${name}`, async () => {
    const { backend } = await closeForRecovery(2);
    using _db = backend.f.db;
    tamper(backend.f, 5, edit);
    backend.restart();
    const reply = await backend.f.send(probe);
    expect([
      reply.status,
      (reply.body as { error?: { code?: string } }).error?.code,
    ]).toEqual([503, "UNAVAILABLE"]);
  });

test("recovery refuses a plain close re-signed with an added evidence member", async () => {
  const backend = await ready("v3", 0);
  using _db = backend.f.db;
  expect(
    (
      await backend.run(
        close("plain-recovery-close", {
          id: "forge-1",
          withoutReceipt: "manual close",
        }),
      )
    ).status,
  ).toBe(200);
  tamper(backend.f, 3, (frame) => {
    frame.evidence = {};
  });
  backend.restart();
  const reply = await backend.f.send(probe);
  expect([
    reply.status,
    (reply.body as { error?: { code?: string } }).error?.code,
  ]).toEqual([503, "UNAVAILABLE"]);
});

test("newestDelivery asserts a stored id and PR close resolves the caller's forge id", async () => {
  const backend = await ready();
  using _db = backend.f.db;
  const db = writableStore(backend.f.storage);
  const image = recovered(db, backend.f.seal());
  expect(newestDelivery(image, "work-1")?.key).toBe("link:work-1:1");
  expect(() => newestDelivery(image, "forge-1")).toThrow();
  const double = github();
  try {
    const reply = await backend.run(close("stored-id-close"));
    expect(reply.status).toBe(200);
  } finally {
    double.restore();
  }
});

test("non-bootstrap project B uses its own repository slug for delivery policy and merge evidence and fails closed without one", async () => {
  const bId = "project-b-id";
  const policyA = { ...mergePolicy, project: "a", repository: "acme/forge" };
  const policyB = {
    ...mergePolicy,
    project: "b",
    repository: "acme/beta",
    repositoryId: 43,
    producer: { ...mergePolicy.producer, repositoryId: 43 },
  };
  const f = guardFixture(
    {
      ...env,
      FORGE_CLOUD_PROJECT: "a",
      FORGE_V3_PROJECTS: "a,b",
      GITHUB_REPOSITORY: "acme/forge",
      GITHUB_REPOSITORY_ID: "42",
      GITHUB_APP_PRIVATE_KEY: privateKey,
      FORGE_MERGE_POLICIES: JSON.stringify({ a: policyA, b: policyB }),
      PROJECTS: {
        idFromName: (name: string) => (name === "b" ? bId : `other:${name}`),
      },
    },
    { id: bId },
  );
  using _db = f.db;
  const postB = async (
    route: string,
    body: unknown,
    headers: Record<string, string>,
  ) => {
    const response = await f.fetch(
      new Request(`https://fixture.example/p/b/${route}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }),
    );
    return { status: response.status, text: await response.text() };
  };
  expect((await postB(probe, {}, {})).status).toBe(200);
  const issued = await postB(
    "devices",
    { device: "laptop", session: "fixture", ttlMs: 3_600_000 },
    {},
  );
  expect(issued.status).toBe(200);
  const token = (JSON.parse(issued.text) as { value: Token }).value;
  const runB = (body: object) => postB("command", body, bearer(token));
  expect((await runB(create)).status).toBe(200);
  expect((await runB(claim)).status).toBe(200);
  expect(
    (await runB(link("link-a-repo", "https://github.com/acme/forge/pull/490")))
      .status,
  ).toBe(200);
  const linksReply = await runB({
    op: "issue.links",
    requestId: "links-b-policy",
    input: { id: "forge-1" },
    context: { actor },
    includeDeliveryPolicy: true,
  });
  expect(linksReply.status).toBe(200);
  expect(resultOf(linksReply).deliveryPolicy).toEqual({
    repository: "acme/beta",
    repositoryId: 43,
    baseBranch: "main",
  });
  const double = github({ repoId: 43, repoSlug: "acme/beta" });
  try {
    const wrongRepoClose = await runB(close("close-a-link"));
    expect([wrongRepoClose.status, errorOf(wrongRepoClose)?.code]).toEqual([
      400,
      "INPUT_INVALID",
    ]);
    expect(double.state.calls).toEqual([]);
    expect(
      (await runB(link("link-b-repo", "https://github.com/acme/beta/pull/490")))
        .status,
    ).toBe(200);
    const { repository: _drop, ...policyBWithoutSlug } = policyB;
    f.env.FORGE_MERGE_POLICIES = JSON.stringify({
      a: policyA,
      b: policyBWithoutSlug,
    });
    const missingSlugLinks = await runB({
      op: "issue.links",
      requestId: "links-b-no-slug",
      input: { id: "forge-1" },
      context: { actor },
      includeDeliveryPolicy: true,
    });
    expect([missingSlugLinks.status, errorOf(missingSlugLinks)?.code]).toEqual([
      503,
      "UNAVAILABLE",
    ]);
    const missingSlugClose = await runB(close("close-b-no-slug"));
    expect([missingSlugClose.status, errorOf(missingSlugClose)?.code]).toEqual([
      503,
      "UNAVAILABLE",
    ]);
    expect(double.state.calls).toEqual([]);
    f.env.FORGE_MERGE_POLICIES = JSON.stringify({ a: policyA, b: policyB });
    const closed = await runB(close("close-b-ok"));
    expect(closed.status).toBe(200);
    expect(
      double.state.calls.some((url) => url.includes("/repos/acme/beta/")),
    ).toBe(true);
    expect(
      double.state.calls.some((url) => url.includes("/repos/acme/forge/")),
    ).toBe(false);
    expect(double.state.tokenRequests).toContainEqual({
      repository_ids: [43],
      permissions: {
        actions: "read",
        checks: "read",
        contents: "read",
        metadata: "read",
        pull_requests: "read",
      },
    });
    const db = writableStore(f.storage);
    const image = recovered(db, f.seal());
    expect(readV3Value(db, image, "evidence", "work-1")).toMatchObject({
      repository: { host: "github.com", owner: "acme", repo: "beta" },
      policy: { project: "b", repositoryId: 43 },
    });
  } finally {
    double.restore();
  }
});

for (const kind of ["v2", "v3"] as const) {
  for (const [label, withLink, mutate] of [
    [
      "missing GITHUB_REPOSITORY, no link",
      false,
      (e: Record<string, unknown>) => {
        delete e.GITHUB_REPOSITORY;
      },
    ],
    [
      "missing GITHUB_REPOSITORY, with link",
      true,
      (e: Record<string, unknown>) => {
        delete e.GITHUB_REPOSITORY;
      },
    ],
    [
      "missing GITHUB_MERGE_POLICY, no link",
      false,
      (e: Record<string, unknown>) => {
        delete e.GITHUB_MERGE_POLICY;
      },
    ],
    [
      "missing GITHUB_MERGE_POLICY, with link",
      true,
      (e: Record<string, unknown>) => {
        delete e.GITHUB_MERGE_POLICY;
      },
    ],
    [
      "disagreeing GITHUB_REPOSITORY_ID, no link",
      false,
      (e: Record<string, unknown>) => {
        e.GITHUB_REPOSITORY_ID = "99";
      },
    ],
    [
      "disagreeing GITHUB_REPOSITORY_ID, with mismatched link",
      true,
      (e: Record<string, unknown>) => {
        e.GITHUB_REPOSITORY_ID = "99";
      },
    ],
  ] as const)
    test(`${kind} PR close refuses misconfigured settings with UNAVAILABLE: ${label}`, async () => {
      const backend = await ready(kind, 0);
      using _db = backend.f.db;
      if (withLink)
        expect(
          (
            await backend.run(
              link(
                "link-1",
                label.includes("mismatched")
                  ? "https://github.com/acme/forge/pull/491"
                  : pullUrl,
              ),
            )
          ).status,
        ).toBe(200);
      mutate(backend.f.env);
      const double = github();
      try {
        const before = kind === "v3" ? commitCount(backend.f) : 0;
        const reply = await backend.run(close("misconfigured-close"));
        expect(reply.status).toBe(503);
        expect(errorOf(reply)).toMatchObject({
          code: "UNAVAILABLE",
          message: "Server merge policy is missing or invalid",
        });
        expect(double.state.calls).toEqual([]);
        if (kind === "v3") expect(commitCount(backend.f)).toBe(before);
      } finally {
        double.restore();
      }
    });

  test(`${kind} PR close keeps INPUT_INVALID when settings are valid and no link exists, and checks auth and lease first when settings are missing`, async () => {
    const backend = await ready(kind, 0);
    using _db = backend.f.db;
    const double = github();
    try {
      const noLink = await backend.run(close("valid-settings-no-link"));
      expect(noLink.status).toBe(400);
      expect(errorOf(noLink)).toMatchObject({
        code: "INPUT_INVALID",
        message: "Newest delivery must name the admitted repository and PR",
        reasonId: "receipt.delivery_mismatch",
      });
      expect(double.state.calls).toEqual([]);

      delete backend.f.env.GITHUB_MERGE_POLICY;
      delete backend.f.env.GITHUB_REPOSITORY;
      expect((await backend.run(release("release-before-close"))).status).toBe(
        200,
      );
      const stale = await backend.run(close("stale-lease-no-settings"));
      expect([stale.status, errorOf(stale)?.code]).toEqual([
        409,
        "LEASE_STALE",
      ]);

      expect(
        (await backend.f.send("revoke", { id: backend.token.id })).status,
      ).toBe(200);
      const revoked = await backend.run(close("revoked-no-settings"));
      expect([revoked.status, errorOf(revoked)?.code]).toEqual([
        401,
        "AUTH_REVOKED",
      ]);
      expect(double.state.calls).toEqual([]);
    } finally {
      double.restore();
    }
  });
}

test("disconnect during GitHub proof leaves no close frame", async () => {
  const backend = await ready();
  using _db = backend.f.db;
  const before = commitCount(backend.f);
  const controller = new AbortController();
  const client = globalThis.fetch;
  const disconnected = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<string>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const reply = await createWorker().fetch(request, {
        ...backend.f.env,
        PROJECTS: {
          idFromName: (name) => name,
          get: () => ({
            fetch(forwarded) {
              forwarded.signal.addEventListener("abort", () =>
                disconnected.resolve(),
              );
              return backend.f.fetch(forwarded);
            },
          }),
        },
      });
      answer.resolve(reply.clone().text());
      return reply;
    },
  });
  const double = github({
    onFirstPull: async () => {
      controller.abort();
      await disconnected.promise;
    },
  });
  try {
    await client(new URL("/p/a/command", server.url), {
      method: "POST",
      headers: bearer(backend.token),
      body: JSON.stringify(close("disconnect")),
      signal: controller.signal,
    }).catch(() => undefined);
    const reply = await answer.promise;
    expect(commitCount(backend.f)).toBe(before);
    expect(reply).toContain("cancelled");
    expect(resultOf(await backend.run(show())).status).toBe("open");
  } finally {
    double.restore();
    await server.stop(true);
  }
}, 30_000);

test("cancelling after commit preserves the close and its replay", async () => {
  const backend = await ready();
  using _db = backend.f.db;
  const double = github();
  try {
    const call = close("late-cancel");
    const controller = new AbortController();
    const request = backend.f.request("command", call, bearer(backend.token));
    const first = await backend.f.fetch(
      new Request(request, { signal: controller.signal }),
    );
    expect(first.status).toBe(200);
    const before = commitCount(backend.f);
    controller.abort();
    const text = await first.text();
    expect(JSON.parse(text)).toMatchObject({ result: { status: "closed" } });
    expect(await backend.run(call)).toEqual({ status: 200, text });
    expect(commitCount(backend.f)).toBe(before);
  } finally {
    double.restore();
  }
}, 30_000);
