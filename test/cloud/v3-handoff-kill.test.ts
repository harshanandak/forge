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
const SESSIONS = ["claude-code", "codex", "gemini"] as const;
const FAULTS = [
  "none",
  "kill-before-write",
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
type CommentsResult = { records: { key: string; value: { body: string } }[] };
type FailureBody = {
  error: {
    code: string;
    message: string;
    observed?: { revision: number; current?: Head };
  };
};

beforeEach(() => setSystemTime(BASE_TIME));
afterEach(() => setSystemTime());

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
  const device = await f.send("devices", {
    device: "verifier",
    session: "verifier",
    ttlMs: 3_600_000,
  });
  const token = (device.body as { value: { token: string } }).value.token;
  let sequence = 0;
  const sendMcp = async (
    session: SessionName,
    op: string,
    rawInput: Record<string, unknown>,
    options: { requestId?: string; leaseGeneration?: number } = {},
  ): Promise<Reply> => {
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
  };
  const readStore = <T>(op: "cloud.head-show" | "issue.comments") =>
    f
      .send(
        "command",
        {
          op,
          requestId: `verify-${++sequence}`,
          input: { id: ISSUE_ID },
          context: { actor: { kind: "agent", id: "verifier" } },
        },
        { authorization: `Bearer ${token}` },
      )
      .then((reply) => resultOf<T>(reply));
  return { f, sendMcp, readStore };
}

const headRevisionFromPack = (pack: string): number => {
  if (pack.includes("Issue HEAD: none recorded")) return 0;
  const match = /Issue HEAD: revision (\d+),/.exec(pack);
  if (match === null)
    throw new Error(`Missing Issue HEAD revision in orient pack: ${pack}`);
  return Number(match[1]);
};

async function verifyOrientAndOverflow(
  sendMcp: Awaited<ReturnType<typeof openProject>>["sendMcp"],
  session: SessionName,
  orient: Orient,
) {
  expect(utf8Bytes(orient)).toBeLessThanOrEqual(ORIENT_CAP_BYTES);
  const firstEntry = orient.omitted?.[0];
  if (firstEntry === undefined) return;
  let cursor: string | undefined = firstEntry.cursor;
  let pages = 0;
  while (cursor !== undefined && pages < 8) {
    const page: Orient = resultOf<Orient>(
      await sendMcp(session, "issue.orient", { id: ISSUE_ID, cursor }),
    );
    expect(utf8Bytes(page)).toBeLessThanOrEqual(ORIENT_CAP_BYTES);
    cursor = page.cursor;
    pages += 1;
  }
  expect(pages).toBeGreaterThan(0);
}

async function runSeededHandoffs(seed: number) {
  const { sendMcp, readStore } = await openProject();
  const nextRand = mulberry32(seed);
  const longBody = "handoff-context ".repeat(320).trim();
  resultOf(
    await sendMcp(SESSIONS[0], "issue.create", {
      title: `Seeded handoff ${seed}`,
      body: longBody,
    }),
  );
  let committedHeadWrites = 0;
  let lastHeadText = "";
  let lastGeneration = 0;
  let lastExpired = false;
  const committedCommentIntents = new Map<string, string>();
  const faultsSeen: Fault[] = [];

  for (let step = 0; step < 20; step++) {
    const session = SESSIONS[step % SESSIONS.length]!;
    const fault = FAULTS[Math.floor(nextRand() * FAULTS.length)]!;
    faultsSeen.push(fault);

    let generation: number;
    let orientedPack: string;
    if (step % 2 === 0) {
      const started = resultOf<OrientedClaim>(
        await sendMcp(session, "cloud.orient-and-claim", {
          id: ISSUE_ID,
          ttlSeconds: LEASE_TTL_SECONDS,
        }),
      );
      await verifyOrientAndOverflow(sendMcp, session, started);
      expect(started.claimed).toBe(true);
      generation = started.lease!.generation;
      orientedPack = started.pack;
    } else {
      const oriented = resultOf<Orient>(
        await sendMcp(session, "issue.orient", { id: ISSUE_ID }),
      );
      await verifyOrientAndOverflow(sendMcp, session, oriented);
      const claim = resultOf<{ generation: number }>(
        await sendMcp(session, "issue.claim", {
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
      const staleReply = await sendMcp(session, "cloud.head-write", {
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

    const headIntent = `head-${seed}-${step}`;
    const headText = `step-${step}-by-${session}`;
    const headInput = {
      id: ISSUE_ID,
      expectRevision,
      current: headText,
      next: `handoff-to-${SESSIONS[(step + 1) % SESSIONS.length]}`,
      leaseGeneration: generation,
      intent_id: headIntent,
    };
    const commentIntent = `comment-${seed}-${step}`;
    const commentBody = `note-${seed}-${step}-by-${session}`;
    const commentInput = {
      id: ISSUE_ID,
      body: commentBody,
      intent_id: commentIntent,
    };

    const headReply = await sendMcp(session, "cloud.head-write", headInput);
    const commentReply = await sendMcp(session, "issue.comment", commentInput);
    const headResult = resultOf<Head>(headReply);
    const commentResult = resultOf<{ id: string }>(commentReply);
    committedHeadWrites += 1;
    lastHeadText = headText;
    committedCommentIntents.set(commentIntent, commentBody);
    expect(headResult.revision).toBe(committedHeadWrites);

    if (fault === "lost-reply") {
      const headReplay = resultOf<Head>(
        await sendMcp(session, "cloud.head-write", headInput),
      );
      const commentReplay = resultOf<{ id: string }>(
        await sendMcp(session, "issue.comment", commentInput),
      );
      expect(headReplay).toEqual(headResult);
      expect(commentReplay).toEqual(commentResult);
    }

    resultOf(
      await sendMcp(
        session,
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
  return { faultsSeen, committedHeadWrites, comments: comments.records.length };
}

test("20 seeded handoffs across three sessions preserve HEAD revision and distinct comments", async () => {
  const summary = await runSeededHandoffs(PRIMARY_SEED);
  expect(summary.committedHeadWrites).toBeGreaterThan(0);
  expect(summary.comments).toBe(summary.committedHeadWrites);
});

for (const seed of EXTRA_SEEDS)
  test(`20 seeded handoffs succeed deterministically for seed ${seed}`, async () => {
    const summary = await runSeededHandoffs(seed);
    expect(summary.committedHeadWrites).toBeGreaterThan(0);
    expect(summary.comments).toBe(summary.committedHeadWrites);
  });

test("lost reply replay returns the original result and changed payload is refused", async () => {
  const { sendMcp, readStore } = await openProject();
  resultOf(await sendMcp("claude-code", "issue.create", { title: "Replay" }));
  const commentInput = {
    id: ISSUE_ID,
    body: "original body",
    intent_id: "lost-1",
  };
  const first = resultOf<{ id: string }>(
    await sendMcp("claude-code", "issue.comment", commentInput),
  );
  const replayed = resultOf<{ id: string }>(
    await sendMcp("claude-code", "issue.comment", commentInput),
  );
  expect(replayed).toEqual(first);
  const changed = await sendMcp("claude-code", "issue.comment", {
    id: ISSUE_ID,
    body: "changed body",
    intent_id: "lost-1",
  });
  expect(changed.status).toBe(409);
  expect(errorOf(changed).code).toBe("INPUT_CONFLICT");
  const explained = await explainIntentConflict(
    Response.json(changed.body, { status: changed.status }),
  );
  expect(((await explained.json()) as FailureBody).error.message).toBe(
    INTENT_CONFLICT_MESSAGE,
  );
  const comments = await readStore<CommentsResult>("issue.comments");
  expect(comments.records.map((item) => item.value.body)).toEqual([
    "original body",
  ]);
});

test("stale expectRevision refuses with observed current HEAD and writes nothing", async () => {
  const { sendMcp, readStore } = await openProject();
  resultOf(await sendMcp("claude-code", "issue.create", { title: "Stale" }));
  resultOf(
    await sendMcp("claude-code", "cloud.head-write", {
      id: ISSUE_ID,
      expectRevision: 0,
      current: "written-by-claude",
      intent_id: "h-1",
    }),
  );
  const refused = await sendMcp("codex", "cloud.head-write", {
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

test("unclear on HEAD surfaces in orient and does not block issue.claim or orient-and-claim", async () => {
  const { sendMcp } = await openProject();
  resultOf(await sendMcp("claude-code", "issue.create", { title: "Unclear" }));
  resultOf(
    await sendMcp("claude-code", "cloud.head-write", {
      id: ISSUE_ID,
      expectRevision: 0,
      current: "Blocked on question",
      unclear: ["Should retry drop old payloads?"],
      intent_id: "h-unclear",
    }),
  );
  const claimed = resultOf<OrientedClaim>(
    await sendMcp("codex", "cloud.orient-and-claim", {
      id: ISSUE_ID,
      ttlSeconds: LEASE_TTL_SECONDS,
    }),
  );
  expect(claimed.claimed).toBe(true);
  expect(claimed.lease?.generation).toBe(1);
  expect(claimed.pack).toContain("unclear (1 open)");
  expect(claimed.pack).toContain("Unclear: Should retry drop old payloads?");
  resultOf(
    await sendMcp(
      "codex",
      "issue.release",
      { id: ISSUE_ID },
      { leaseGeneration: 1 },
    ),
  );
  const directClaim = resultOf<{ generation: number }>(
    await sendMcp("gemini", "issue.claim", {
      id: ISSUE_ID,
      ttlSeconds: LEASE_TTL_SECONDS,
    }),
  );
  expect(directClaim.generation).toBe(2);
});

test("killed holder lease expires so next session claims higher generation and old write is LEASE_STALE", async () => {
  const { sendMcp, readStore } = await openProject();
  resultOf(await sendMcp("claude-code", "issue.create", { title: "Killed" }));
  const first = resultOf<{ generation: number }>(
    await sendMcp("claude-code", "issue.claim", {
      id: ISSUE_ID,
      ttlSeconds: LEASE_TTL_SECONDS,
    }),
  );
  expect(first.generation).toBe(1);
  setSystemTime(Date.now() + LEASE_EXPIRE_ADVANCE_MS);
  const second = resultOf<{ generation: number }>(
    await sendMcp("codex", "issue.claim", {
      id: ISSUE_ID,
      ttlSeconds: LEASE_TTL_SECONDS,
    }),
  );
  expect(second.generation).toBe(2);
  const staleHead = await sendMcp("claude-code", "cloud.head-write", {
    id: ISSUE_ID,
    expectRevision: 0,
    current: "late-write",
    leaseGeneration: 1,
    intent_id: "h-late",
  });
  expect(errorOf(staleHead).code).toBe("LEASE_STALE");
  const staleRelease = await sendMcp(
    "claude-code",
    "issue.release",
    { id: ISSUE_ID },
    { leaseGeneration: 1 },
  );
  expect(errorOf(staleRelease).code).toBe("LEASE_STALE");
  const head = await readStore<Head>("cloud.head-show");
  expect(head.revision).toBe(0);
});
