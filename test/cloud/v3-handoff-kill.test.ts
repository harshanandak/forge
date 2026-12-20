import { timingSafeEqual } from "node:crypto";
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import {
  explainIntentConflict,
  resolveIntent,
} from "../../cloud/src/mcp-idempotency.ts";
import { INTENT_CONFLICT_MESSAGE } from "../../src/contract/retry-key.ts";
import { guardFixture, newKey, probe } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

setDefaultTimeout(30_000);

const PROJECT = "a";
const ISSUE_ID = "forge-1";
const BASE_TIME = Date.parse("2026-12-20T12:00:00.000Z");
const LEASE_TTL_SECONDS = 60;
const LEASE_EXPIRE_ADVANCE_MS = LEASE_TTL_SECONDS * 1000 + 1000;
const ORIENT_CAP_BYTES = 4096;
const PRIMARY_SEED = 0x2841_0001;
const EXTRA_SEEDS = [0x1029_3847, 0x55aa_1234, 0xc0de_f00d] as const;
const ALL_SEEDS = [PRIMARY_SEED, ...EXTRA_SEEDS] as const;
const SESSIONS = ["claude-code", "codex", "gemini"] as const;
const FAULTS = [
  "none",
  "kill-before-write",
  "kill-between-head-and-comment",
  "lost-reply",
  "stale-writer",
] as const;

type SessionName = (typeof SESSIONS)[number];
type Fault = (typeof FAULTS)[number];
type Reply = { status: number; body: unknown };
type Head = {
  id: string;
  revision: number;
  current: string;
  unclear?: string[];
  leaseGeneration?: number;
};
type Orient = {
  id: string;
  pack: string;
  omitted?: { section: string; bytes: number; cursor: string }[];
  cursor?: string;
};
type OrientedClaim = Orient & {
  claimed: boolean;
  lease?: { generation: number; expiresAt: string };
  refusal?: { code: string; message: string };
};
type CommentsResult = {
  records: { key: string; value: { body: string } }[];
};
type FailureBody = {
  error: {
    code: string;
    message: string;
    observed?: { revision: number; current?: Head };
  };
};
type PersistedRecovery = {
  session: SessionName;
  headInput: Record<string, unknown>;
  commentInput: Record<string, unknown>;
};
type SessionClient = {
  session: SessionName;
  send: (
    op: string,
    rawInput: Record<string, unknown>,
    options?: { requestId?: string; leaseGeneration?: number },
  ) => Promise<Reply>;
};
type FaultCounts = Record<Fault, number>;

beforeEach(() => setSystemTime(BASE_TIME));
afterEach(() => setSystemTime());

const emptyCounts = (): FaultCounts => ({
  none: 0,
  "kill-before-write": 0,
  "kill-between-head-and-comment": 0,
  "lost-reply": 0,
  "stale-writer": 0,
});

const mulberry32 = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b_79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
};

const utf8Bytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).length;

const resultOf = <T>(reply: Reply): T => {
  expect(reply.status).toBe(200);
  return (reply.body as { result: T }).result;
};

const errorOf = (reply: Reply): FailureBody["error"] =>
  (reply.body as FailureBody).error;

async function openProject() {
  const f = guardFixture({
    FORGE_CLOUD_PROJECT: PROJECT,
    FORGE_CLOUD_ID_PREFIX: "forge",
    ADMIN_TOKEN: newKey(),
  });
  expect((await f.send(probe, {})).status).toBe(200);
  let sequence = 0;
  const openSession = (session: SessionName): SessionClient => ({
    session,
    send: async (op, rawInput, options = {}) => {
      const owner = `oauth-owner:${session}`;
      const resolved = await resolveIntent(PROJECT, op, rawInput);
      if (resolved.kind === "invalid")
        throw new Error(`Invalid intent_id for ${op}`);
      const requestId =
        resolved.kind === "keyed"
          ? resolved.requestId
          : (options.requestId ?? `handoff-${++sequence}`);
      const input = resolved.kind === "keyed" ? resolved.input : rawInput;
      return f.send(
        "mcp",
        {
          op,
          requestId,
          input,
          context: {
            actor: { kind: "agent", id: session },
            session: { id: session },
            ...(options.leaseGeneration === undefined
              ? {}
              : { leaseGeneration: options.leaseGeneration }),
          },
        },
        {
          "X-Forge-Owner": owner,
          "X-Forge-Owner-Expires": String(Date.now() + 60_000),
        },
      );
    },
  });
  const readStore = async <T>(op: "cloud.head-show" | "issue.comments") => {
    const device = await f.send("devices", {
      device: "verifier",
      session: "verifier",
      ttlMs: 3_600_000,
    });
    const token = (device.body as { value: { token: string } }).value.token;
    return resultOf<T>(
      await f.send(
        "command",
        {
          op,
          requestId: `verify-${++sequence}`,
          input: { id: ISSUE_ID },
          context: { actor: { kind: "agent", id: "verifier" } },
        },
        { authorization: `Bearer ${token}` },
      ),
    );
  };
  return { f, openSession, readStore };
}

const headRevisionFromPack = (pack: string): number => {
  if (pack.includes("Issue HEAD: none recorded")) return 0;
  const match = /Issue HEAD: revision (\d+),/.exec(pack);
  if (match === null)
    throw new Error(`Missing Issue HEAD revision in orient pack: ${pack}`);
  return Number(match[1]);
};

const MAX_OVERFLOW_PAGES = 16;

async function readOverflowSection(client: SessionClient, cursor: string) {
  let text = "";
  let current: string | undefined = cursor;
  let pages = 0;
  const seen = new Set<string>();
  while (current !== undefined && pages < MAX_OVERFLOW_PAGES) {
    expect(seen.has(current)).toBe(false);
    seen.add(current);
    const page: Orient = resultOf<Orient>(
      await client.send("issue.orient", { id: ISSUE_ID, cursor: current }),
    );
    expect(utf8Bytes(page)).toBeLessThanOrEqual(ORIENT_CAP_BYTES);
    const chunk = page.pack.split("\n\n").slice(1).join("\n\n");
    if (pages === 0)
      expect(chunk.length > 0 || page.cursor !== undefined).toBe(true);
    text += chunk;
    current = page.cursor;
    pages += 1;
  }
  expect(current).toBeUndefined();
  expect(pages).toBeGreaterThan(0);
  return text;
}

async function verifyOmittedSections(
  client: SessionClient,
  omitted: readonly { section: string; bytes: number; cursor: string }[],
  expected: { body: string; comments: readonly string[] },
) {
  const sections = new Map<string, string>();
  for (const entry of omitted)
    sections.set(
      entry.section,
      await readOverflowSection(client, entry.cursor),
    );
  const body = sections.get("body");
  if (body !== undefined)
    expect(body).toBe(`## Issue body (untrusted)\n${expected.body}`);
  const comments = sections.get("comments");
  if (comments !== undefined)
    for (const commentBody of expected.comments)
      expect(comments).toContain(commentBody);
  return sections;
}

async function runSeededHandoffs(seed: number) {
  const { f, openSession, readStore } = await openProject();
  const nextRand = mulberry32(seed);
  const longBody = "handoff-context ".repeat(320).trim();
  resultOf(
    await openSession(SESSIONS[0]).send("issue.create", {
      title: `Seeded handoff ${seed}`,
      body: longBody,
    }),
  );
  let committedHeadWrites = 0;
  let lastHeadText = "";
  let lastGeneration = 0;
  let lastExpired = false;
  const committedCommentIntents = new Map<string, string>();
  const counts = emptyCounts();

  for (let step = 0; step < 20; step++) {
    const session = SESSIONS[step % SESSIONS.length]!;
    const fault = FAULTS[Math.floor(nextRand() * FAULTS.length)]!;
    counts[fault] += 1;
    const client = openSession(session);

    let generation: number;
    let orientedPack: string;
    if (step % 2 === 0) {
      const started = resultOf<OrientedClaim>(
        await client.send("cloud.orient-and-claim", {
          id: ISSUE_ID,
          ttlSeconds: LEASE_TTL_SECONDS,
        }),
      );
      expect(utf8Bytes(started)).toBeLessThanOrEqual(ORIENT_CAP_BYTES);
      expect(started.claimed).toBe(true);
      generation = started.lease!.generation;
      orientedPack = started.pack;
      await verifyOmittedSections(client, started.omitted ?? [], {
        body: longBody,
        comments: [...committedCommentIntents.values()],
      });
    } else {
      const oriented = resultOf<Orient>(
        await client.send("issue.orient", { id: ISSUE_ID }),
      );
      expect(utf8Bytes(oriented)).toBeLessThanOrEqual(ORIENT_CAP_BYTES);
      await verifyOmittedSections(client, oriented.omitted ?? [], {
        body: longBody,
        comments: [...committedCommentIntents.values()],
      });
      const claim = resultOf<{ generation: number }>(
        await client.send("issue.claim", {
          id: ISSUE_ID,
          ttlSeconds: LEASE_TTL_SECONDS,
        }),
      );
      generation = claim.generation;
      orientedPack = oriented.pack;
    }

    if (lastExpired) expect(generation).toBeGreaterThan(lastGeneration);
    lastGeneration = generation;

    const headRevision = headRevisionFromPack(orientedPack);
    expect(headRevision).toBe(committedHeadWrites);

    if (fault === "kill-before-write") {
      setSystemTime(Date.now() + LEASE_EXPIRE_ADVANCE_MS);
      lastExpired = true;
      continue;
    }
    lastExpired = false;

    let expectRevision = headRevision;
    if (fault === "stale-writer") {
      const staleRevision = headRevision === 0 ? 1 : headRevision - 1;
      const staleReply = await client.send("cloud.head-write", {
        id: ISSUE_ID,
        expectRevision: staleRevision,
        current: `stale-${seed}-${step}`,
        leaseGeneration: generation,
        intent_id: `head-stale-${seed}-${step}`,
      });
      expect(staleReply.status).toBe(409);
      const err = errorOf(staleReply);
      expect(err.code).toBe("REVISION_CONFLICT");
      expect(err.observed?.revision).toBe(headRevision);
      if (headRevision > 0)
        expect(err.observed?.current?.current).toBe(lastHeadText);
      expectRevision = err.observed!.revision;
    }

    const headText = `step-${step}-by-${session}`;
    const commentIntent = `comment-${seed}-${step}`;
    const commentBody = `note-${seed}-${step}-by-${session}`;
    const recovery: PersistedRecovery = {
      session,
      headInput: {
        id: ISSUE_ID,
        expectRevision,
        current: headText,
        next: `handoff-to-${SESSIONS[(step + 1) % SESSIONS.length]}`,
        leaseGeneration: generation,
        intent_id: `head-${seed}-${step}`,
      },
      commentInput: {
        id: ISSUE_ID,
        body: commentBody,
        intent_id: commentIntent,
      },
    };

    const headResult = resultOf<Head>(
      await client.send("cloud.head-write", recovery.headInput),
    );
    committedHeadWrites += 1;
    lastHeadText = headText;
    expect(headResult.revision).toBe(committedHeadWrites);

    let active: SessionClient = client;
    if (fault === "kill-between-head-and-comment") {
      f.restart();
      active = openSession(recovery.session);
      const replayedHead = resultOf<Head>(
        await active.send("cloud.head-write", recovery.headInput),
      );
      expect(replayedHead).toEqual(headResult);
    }

    const commentResult = resultOf<{ id: string }>(
      await active.send("issue.comment", recovery.commentInput),
    );
    committedCommentIntents.set(commentIntent, commentBody);

    if (fault === "lost-reply") {
      f.restart();
      active = openSession(recovery.session);
      const replayedHead = resultOf<Head>(
        await active.send("cloud.head-write", recovery.headInput),
      );
      const replayedComment = resultOf<{ id: string }>(
        await active.send("issue.comment", recovery.commentInput),
      );
      expect(replayedHead).toEqual(headResult);
      expect(replayedComment).toEqual(commentResult);
    }

    resultOf(
      await active.send(
        "issue.release",
        { id: ISSUE_ID },
        { leaseGeneration: generation },
      ),
    );
  }

  const finalHead = await readStore<Head>("cloud.head-show");
  const comments = await readStore<CommentsResult>("issue.comments");
  expect(finalHead.revision).toBe(committedHeadWrites);
  expect(finalHead.current).toBe(lastHeadText);
  expect(comments.records.length).toBe(committedCommentIntents.size);
  expect(new Set(comments.records.map((item) => item.value.body)).size).toBe(
    committedCommentIntents.size,
  );
  return { counts, committedHeadWrites, comments: comments.records.length };
}

test("20 seeded handoffs across four seeds hit every fault class and preserve store integrity", async () => {
  const total = emptyCounts();
  for (const seed of ALL_SEEDS) {
    const summary = await runSeededHandoffs(seed);
    expect(summary.committedHeadWrites).toBeGreaterThan(0);
    expect(summary.comments).toBe(summary.committedHeadWrites);
    for (const fault of FAULTS) total[fault] += summary.counts[fault];
  }
  for (const fault of FAULTS) expect(total[fault]).toBeGreaterThan(0);
});

test("interrupted writer recovers from persisted intent after restart without duplicate writes", async () => {
  const { f, openSession, readStore } = await openProject();
  const writer = openSession("claude-code");
  resultOf(await writer.send("issue.create", { title: "Restart recovery" }));
  const claim = resultOf<{ generation: number }>(
    await writer.send("issue.claim", {
      id: ISSUE_ID,
      ttlSeconds: LEASE_TTL_SECONDS,
    }),
  );
  const recovery: PersistedRecovery = {
    session: "claude-code",
    headInput: {
      id: ISSUE_ID,
      expectRevision: 0,
      current: "committed-before-crash",
      leaseGeneration: claim.generation,
      intent_id: "persist-head-1",
    },
    commentInput: {
      id: ISSUE_ID,
      body: "committed-comment-before-crash",
      intent_id: "persist-comment-1",
    },
  };
  const originalHead = resultOf<Head>(
    await writer.send("cloud.head-write", recovery.headInput),
  );
  const originalComment = resultOf<{ id: string }>(
    await writer.send("issue.comment", recovery.commentInput),
  );
  f.restart();
  const fresh = openSession(recovery.session);
  expect(
    resultOf<Head>(await fresh.send("cloud.head-write", recovery.headInput)),
  ).toEqual(originalHead);
  expect(
    resultOf<{ id: string }>(
      await fresh.send("issue.comment", recovery.commentInput),
    ),
  ).toEqual(originalComment);
  const changed = await fresh.send("issue.comment", {
    ...recovery.commentInput,
    body: "mutated-after-crash",
  });
  expect(changed.status).toBe(409);
  expect(errorOf(changed).code).toBe("INPUT_CONFLICT");
  const explained = await explainIntentConflict(
    Response.json(changed.body, { status: changed.status }),
  );
  expect(((await explained.json()) as FailureBody).error.message).toBe(
    INTENT_CONFLICT_MESSAGE,
  );
  expect((await readStore<Head>("cloud.head-show")).revision).toBe(1);
  expect(
    (await readStore<CommentsResult>("issue.comments")).records.map(
      (item) => item.value.body,
    ),
  ).toEqual(["committed-comment-before-crash"]);
});

test("fresh session reassembles every omitted orient section under 4 KB", async () => {
  const { f, openSession } = await openProject();
  const writer = openSession("claude-code");
  const longBody = "body-seg ".repeat(450).trim();
  resultOf(
    await writer.send("issue.create", { title: "Overflow", body: longBody }),
  );
  const commentBodies = Array.from(
    { length: 6 },
    (_, n) => `comment-${n} ${"z".repeat(450)}`,
  );
  for (const [n, body] of commentBodies.entries())
    resultOf(
      await writer.send("issue.comment", {
        id: ISSUE_ID,
        body,
        intent_id: `ovf-c-${n}`,
      }),
    );
  resultOf(
    await writer.send("cloud.head-write", {
      id: ISSUE_ID,
      expectRevision: 0,
      current: "c".repeat(600),
      why: "w".repeat(600),
      next: "n".repeat(400),
      intent_id: "ovf-head",
    }),
  );
  f.restart();
  const reader = openSession("gemini");
  const orient = resultOf<Orient>(
    await reader.send("issue.orient", { id: ISSUE_ID }),
  );
  expect(utf8Bytes(orient)).toBeLessThanOrEqual(ORIENT_CAP_BYTES);
  const omitted = orient.omitted ?? [];
  expect(omitted.map((entry) => entry.section)).toContain("body");
  expect(omitted.map((entry) => entry.section)).toContain("comments");
  const sections = await verifyOmittedSections(reader, omitted, {
    body: longBody,
    comments: commentBodies,
  });
  expect(sections.has("body")).toBe(true);
  expect(sections.has("comments")).toBe(true);
});

test("stale expectRevision refuses with observed current HEAD and writes nothing", async () => {
  const { openSession, readStore } = await openProject();
  resultOf(
    await openSession("claude-code").send("issue.create", { title: "Stale" }),
  );
  resultOf(
    await openSession("claude-code").send("cloud.head-write", {
      id: ISSUE_ID,
      expectRevision: 0,
      current: "written-by-claude",
      intent_id: "h-1",
    }),
  );
  const refused = await openSession("codex").send("cloud.head-write", {
    id: ISSUE_ID,
    expectRevision: 0,
    current: "stale-overwrite",
    intent_id: "h-stale",
  });
  expect(refused.status).toBe(409);
  expect(errorOf(refused)).toMatchObject({
    code: "REVISION_CONFLICT",
    observed: {
      revision: 1,
      current: { revision: 1, current: "written-by-claude" },
    },
  });
  const head = await readStore<Head>("cloud.head-show");
  expect(head.revision).toBe(1);
  expect(head.current).toBe("written-by-claude");
});

test("unclear on HEAD blocks claims until answered", async () => {
  const { openSession } = await openProject();
  resultOf(
    await openSession("claude-code").send("issue.create", { title: "Unclear" }),
  );
  resultOf(
    await openSession("claude-code").send("cloud.head-write", {
      id: ISSUE_ID,
      expectRevision: 0,
      current: "Blocked on question",
      unclear: ["Should retry drop old payloads?"],
      intent_id: "h-unclear",
    }),
  );
  const oriented = resultOf<Orient>(
    await openSession("gemini").send("issue.orient", { id: ISSUE_ID }),
  );
  expect(oriented.pack).toContain("unclear (1 open)");
  expect(oriented.pack).toContain("Unclear: Should retry drop old payloads?");
  const started = resultOf<OrientedClaim>(
    await openSession("codex").send("cloud.orient-and-claim", {
      id: ISSUE_ID,
      ttlSeconds: LEASE_TTL_SECONDS,
    }),
  );
  expect(started.claimed).toBe(false);
  expect(started.refusal?.code).toBe("CLAIM_BLOCKED");
  expect(started.pack).toContain("Unclear: Should retry drop old payloads?");
  const refused = await openSession("gemini").send("issue.claim", {
    id: ISSUE_ID,
    ttlSeconds: LEASE_TTL_SECONDS,
  });
  expect(refused.status).toBe(409);
  expect(errorOf(refused).code).toBe("CLAIM_BLOCKED");
  const cleared = resultOf<Head>(
    await openSession("gemini").send("cloud.head-write", {
      id: ISSUE_ID,
      expectRevision: 1,
      current: "Answered: keep old payloads",
      intent_id: "h-unclear-answered",
    }),
  );
  expect(cleared.revision).toBe(2);
  expect(cleared.unclear).toBeUndefined();
  const claimed = resultOf<{ generation: number }>(
    await openSession("gemini").send("issue.claim", {
      id: ISSUE_ID,
      ttlSeconds: LEASE_TTL_SECONDS,
    }),
  );
  expect(claimed.generation).toBe(1);
});

test("killed holder lease expires so next session claims higher generation and old write is LEASE_STALE", async () => {
  const { openSession, readStore } = await openProject();
  resultOf(
    await openSession("claude-code").send("issue.create", { title: "Killed" }),
  );
  const first = resultOf<{ generation: number }>(
    await openSession("claude-code").send("issue.claim", {
      id: ISSUE_ID,
      ttlSeconds: LEASE_TTL_SECONDS,
    }),
  );
  expect(first.generation).toBe(1);
  setSystemTime(Date.now() + LEASE_EXPIRE_ADVANCE_MS);
  const second = resultOf<{ generation: number }>(
    await openSession("codex").send("issue.claim", {
      id: ISSUE_ID,
      ttlSeconds: LEASE_TTL_SECONDS,
    }),
  );
  expect(second.generation).toBe(2);
  const staleHead = await openSession("claude-code").send("cloud.head-write", {
    id: ISSUE_ID,
    expectRevision: 0,
    current: "late-write",
    leaseGeneration: 1,
    intent_id: "h-late",
  });
  expect(errorOf(staleHead).code).toBe("LEASE_STALE");
  const staleRelease = await openSession("claude-code").send(
    "issue.release",
    { id: ISSUE_ID },
    { leaseGeneration: 1 },
  );
  expect(errorOf(staleRelease).code).toBe("LEASE_STALE");
  expect((await readStore<Head>("cloud.head-show")).revision).toBe(0);
});
