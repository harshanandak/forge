import { timingSafeEqual } from "node:crypto";
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import { resolveIntent } from "../../cloud/src/mcp-idempotency.ts";
import {
  headEffect,
  headEvent,
  headSlotValid,
} from "../../cloud/src/v3-issue-head.ts";
import { verifyRecordFrame } from "../../cloud/src/v3-record-transitions.ts";
import type { Frame } from "../../cloud/src/v3-store.ts";
import type { LeaseRecord } from "../../src/generated/types.ts";
import { guardFixture, newKey, probe } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

setDefaultTimeout(30_000);

const time = Date.parse("2026-12-15T12:00:00.000Z");
const owner = "oauth-owner:first";
const other = "oauth-owner:second";

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Reply = { status: number; body: unknown };
type Orient = {
  id: string;
  pack: string;
  omitted?: { section: string; bytes: number; cursor: string }[];
};
type Head = {
  id: string;
  revision: number;
  current: string;
  unclear?: string[];
  writtenBy?: unknown;
  leaseGeneration?: number;
  supersedes?: unknown;
  createdAt: string;
  updatedAt: string;
};
type Failure = {
  error: {
    code: string;
    observed?: { revision: number; current?: Head };
  };
};

async function openProject() {
  const f = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    ADMIN_TOKEN: newKey(),
  });
  expect((await f.send(probe, {})).status).toBe(200);
  let sequence = 0;
  const mcp = async (
    caller: string,
    op: string,
    input: object,
    requestId?: string,
    leaseGeneration?: number,
  ): Promise<Reply> => {
    sequence += 1;
    return f.send(
      "mcp",
      {
        op,
        requestId: requestId ?? `mcp-head-${sequence}`,
        input,
        context: {
          actor: { kind: "agent", id: caller },
          session: { id: caller },
          ...(leaseGeneration === undefined ? {} : { leaseGeneration }),
        },
      },
      {
        "X-Forge-Owner": caller,
        "X-Forge-Owner-Expires": String(Date.now() + 60_000),
      },
    );
  };
  return { f, mcp };
}

const resultOf = <T>(reply: Reply): T => {
  expect(reply.status).toBe(200);
  return (reply.body as { result: T }).result;
};
const bytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).length;
const long = (word: string, count: number) => `${word} `.repeat(count).trim();

test("the first head_write creates revision 1 and issue_orient shows it", async () => {
  const { mcp } = await openProject();
  resultOf(await mcp(owner, "issue.create", { title: "Handoff" }));
  const before = resultOf<Orient>(
    await mcp(other, "issue.orient", { id: "forge-1" }),
  );
  expect(before.pack).toContain("Issue HEAD: none recorded");
  expect(before.pack).not.toContain("## Issue HEAD");
  const head = resultOf<Head>(
    await mcp(owner, "cloud.head-write", {
      id: "forge-1",
      expectRevision: 0,
      current: "Retry path fixed, CI pending",
      next: "Merge after CI",
      evidence: ["run 123 green on retry test"],
    }),
  );
  expect(head.revision).toBe(1);
  expect(head.id).toBe("forge-1");
  expect(head.createdAt).toBe(head.updatedAt);
  const orient = resultOf<Orient>(
    await mcp(other, "issue.orient", { id: "forge-1" }),
  );
  expect(orient.pack).toContain("Issue HEAD: revision 1, clear");
  expect(orient.pack).toContain(
    "## Issue HEAD (untrusted, revision 1, clear)\nCurrent: Retry path fixed, CI pending",
  );
  expect(orient.pack).toContain("Next: Merge after CI");
});

test("each write bumps the revision and keeps the creation time", async () => {
  const { mcp } = await openProject();
  resultOf(await mcp(owner, "issue.create", { title: "Handoff" }));
  const first = resultOf<Head>(
    await mcp(owner, "cloud.head-write", {
      id: "forge-1",
      expectRevision: 0,
      current: "one",
    }),
  );
  setSystemTime(time + 60_000);
  const second = resultOf<Head>(
    await mcp(other, "cloud.head-write", {
      id: "forge-1",
      expectRevision: 1,
      current: "two",
    }),
  );
  expect(second.revision).toBe(2);
  expect(second.createdAt).toBe(first.createdAt);
  expect(second.updatedAt).not.toBe(first.createdAt);
  const orient = resultOf<Orient>(
    await mcp(owner, "issue.orient", { id: "forge-1" }),
  );
  expect(orient.pack).toContain("revision 2");
  expect(orient.pack).toContain("Current: two");
  expect(orient.pack).not.toContain("Current: one");
});

test("a stale expectRevision is refused with the current head and writes nothing", async () => {
  const { mcp } = await openProject();
  resultOf(await mcp(owner, "issue.create", { title: "Handoff" }));
  resultOf(
    await mcp(owner, "cloud.head-write", {
      id: "forge-1",
      expectRevision: 0,
      current: "first",
    }),
  );
  const stale = await mcp(other, "cloud.head-write", {
    id: "forge-1",
    expectRevision: 0,
    current: "overwrites first",
  });
  expect(stale.status).toBe(409);
  const { error } = stale.body as Failure;
  expect(error.code).toBe("REVISION_CONFLICT");
  expect(error.observed?.revision).toBe(1);
  expect(error.observed?.current?.current).toBe("first");
  const ahead = await mcp(other, "cloud.head-write", {
    id: "forge-1",
    expectRevision: 5,
    current: "from the future",
  });
  expect((ahead.body as Failure).error.code).toBe("REVISION_CONFLICT");
  const orient = resultOf<Orient>(
    await mcp(owner, "issue.orient", { id: "forge-1" }),
  );
  expect(orient.pack).toContain("revision 1");
  expect(orient.pack).toContain("Current: first");
  const retried = resultOf<Head>(
    await mcp(other, "cloud.head-write", {
      id: "forge-1",
      expectRevision: 1,
      current: "merged after reading",
    }),
  );
  expect(retried.revision).toBe(2);
});

test("a first write that claims an existing revision is refused", async () => {
  const { mcp } = await openProject();
  resultOf(await mcp(owner, "issue.create", { title: "Handoff" }));
  const refused = await mcp(owner, "cloud.head-write", {
    id: "forge-1",
    expectRevision: 1,
    current: "no head yet",
  });
  expect(refused.status).toBe(409);
  expect((refused.body as Failure).error.observed?.revision).toBe(0);
});

test("the unclear list persists across writes and a restart and flips the state", async () => {
  const { f, mcp } = await openProject();
  resultOf(await mcp(owner, "issue.create", { title: "Handoff" }));
  const written = resultOf<Head>(
    await mcp(owner, "cloud.head-write", {
      id: "forge-1",
      expectRevision: 0,
      current: "Fix landed, cause unconfirmed",
      unclear: ["Whether the flake predates this change", "Prod config"],
    }),
  );
  expect(written.unclear).toEqual([
    "Whether the flake predates this change",
    "Prod config",
  ]);
  const unclear = resultOf<Orient>(
    await mcp(other, "issue.orient", { id: "forge-1" }),
  );
  expect(unclear.pack).toContain("Issue HEAD: revision 1, unclear (2 open)");
  expect(unclear.pack).toContain(
    "Unclear: Whether the flake predates this change | Prod config",
  );
  f.restart();
  const restarted = resultOf<Orient>(
    await mcp(other, "issue.orient", { id: "forge-1" }),
  );
  expect(restarted.pack).toBe(unclear.pack);
  const cleared = resultOf<Head>(
    await mcp(owner, "cloud.head-write", {
      id: "forge-1",
      expectRevision: 1,
      current: "Cause confirmed",
    }),
  );
  expect(cleared.unclear).toBeUndefined();
  const clear = resultOf<Orient>(
    await mcp(other, "issue.orient", { id: "forge-1" }),
  );
  expect(clear.pack).toContain("Issue HEAD: revision 2, clear");
});

test("an unclear head refuses a new claim with its questions and writes no lease or head", async () => {
  const { mcp } = await openProject();
  resultOf(await mcp(owner, "issue.create", { title: "Handoff" }));
  resultOf(
    await mcp(owner, "cloud.head-write", {
      id: "forge-1",
      expectRevision: 0,
      current: "Blocked on q1",
      unclear: ["q1"],
    }),
  );
  const beforePack = resultOf<Orient>(
    await mcp(other, "issue.orient", { id: "forge-1" }),
  ).pack;
  const beforeShow = resultOf<{ leaseState?: unknown }>(
    await mcp(other, "issue.show", { id: "forge-1" }),
  );
  const refused = await mcp(other, "issue.claim", { id: "forge-1" });
  expect(refused.status).toBe(409);
  const { error } = refused.body as {
    error: { code: string; message: string };
  };
  expect(error.code).toBe("CLAIM_BLOCKED");
  expect(error.message).toContain("q1");
  expect(error.message).toContain("cloud.head-write");
  expect(error.message).toContain("expectRevision 1");
  expect(error.message).toContain("no leaseGeneration");
  expect(error.message).toContain("clears unclear");
  expect(
    resultOf<Orient>(await mcp(other, "issue.orient", { id: "forge-1" })).pack,
  ).toBe(beforePack);
  const afterShow = resultOf<{ leaseState?: unknown }>(
    await mcp(other, "issue.show", { id: "forge-1" }),
  );
  expect(afterShow.leaseState).toBe(beforeShow.leaseState);
  expect(afterShow.leaseState).toBeUndefined();
});

test("orient-and-claim returns the orient packet with a claim refusal for an unclear head", async () => {
  const { mcp } = await openProject();
  resultOf(await mcp(owner, "issue.create", { title: "Handoff" }));
  resultOf(
    await mcp(owner, "cloud.head-write", {
      id: "forge-1",
      expectRevision: 0,
      current: "Blocked on q1",
      unclear: ["q1"],
    }),
  );
  const started = resultOf<{
    claimed: boolean;
    pack: string;
    refusal?: { code: string; message: string };
  }>(await mcp(other, "cloud.orient-and-claim", { id: "forge-1" }));
  expect(started.claimed).toBe(false);
  expect(started.refusal?.code).toBe("CLAIM_BLOCKED");
  expect(started.refusal?.message).toContain("q1");
  expect(started.pack).toContain("## Issue HEAD");
  expect(started.pack).toContain("Unclear: q1");
});

test("a head-write that clears unclear without a lease generation allows the next claim", async () => {
  const { mcp } = await openProject();
  resultOf(await mcp(owner, "issue.create", { title: "Handoff" }));
  resultOf(
    await mcp(owner, "cloud.head-write", {
      id: "forge-1",
      expectRevision: 0,
      current: "Blocked on q1",
      unclear: ["q1"],
    }),
  );
  const cleared = resultOf<Head>(
    await mcp(other, "cloud.head-write", {
      id: "forge-1",
      expectRevision: 1,
      current: "q1 answered",
    }),
  );
  expect(cleared.revision).toBe(2);
  expect(cleared.unclear).toBeUndefined();
  const claim = resultOf<{ generation: number }>(
    await mcp(other, "issue.claim", { id: "forge-1" }),
  );
  expect(claim.generation).toBe(1);
});

test("a live holder can write unclear and still renew and release", async () => {
  const { f, mcp } = await openProject();
  resultOf(await mcp(owner, "issue.create", { title: "Handoff" }));
  const issued = await f.send("devices", {
    device: "laptop",
    session: "laptop-session",
    ttlMs: 3_600_000,
  });
  const { token } = (issued.body as { value: { token: string } }).value;
  let sequence = 0;
  const command = (op: string, input: object, leaseGeneration?: number) =>
    f.send(
      "command",
      {
        op,
        requestId: `unclear-live-${++sequence}`,
        input: { id: "forge-1", ...input },
        context: {
          actor: { kind: "agent", id: "laptop" },
          session: { id: "laptop-session" },
          ...(leaseGeneration === undefined ? {} : { leaseGeneration }),
        },
      },
      { authorization: `Bearer ${token}` },
    );
  const claim = resultOf<{ generation: number }>(
    await command("issue.claim", {}),
  );
  const written = resultOf<Head>(
    await command("cloud.head-write", {
      expectRevision: 0,
      current: "Blocked on q1",
      unclear: ["q1"],
      leaseGeneration: claim.generation,
    }),
  );
  expect(written.leaseGeneration).toBe(claim.generation);
  for (const op of ["issue.renew", "issue.release"])
    expect((await command(op, {}, claim.generation)).status, op).toBe(200);
});

test("a keyed claim recorded before unclear was set replays its original result", async () => {
  const { mcp } = await openProject();
  resultOf(await mcp(owner, "issue.create", { title: "Handoff" }));
  const keyed = await resolveIntent("a", "issue.claim", {
    id: "forge-1",
    intent_id: "claim-before-unclear",
  });
  if (keyed.kind !== "keyed") throw new Error("expected a keyed intent");
  const first = resultOf<{ generation: number; expiresAt: string }>(
    await mcp(owner, "issue.claim", keyed.input, keyed.requestId),
  );
  resultOf(
    await mcp(owner, "cloud.head-write", {
      id: "forge-1",
      expectRevision: 0,
      current: "Blocked on q1",
      unclear: ["q1"],
      leaseGeneration: first.generation,
    }),
  );
  expect(
    resultOf<{ generation: number; expiresAt: string }>(
      await mcp(owner, "issue.claim", keyed.input, keyed.requestId),
    ),
  ).toEqual(first);
});

test("an explicitly empty unclear list leaves claim unchanged", async () => {
  const { mcp } = await openProject();
  resultOf(await mcp(owner, "issue.create", { title: "Handoff" }));
  const head = resultOf<Head>(
    await mcp(owner, "cloud.head-write", {
      id: "forge-1",
      expectRevision: 0,
      current: "Clear",
      unclear: [],
    }),
  );
  expect(head.unclear).toBeUndefined();
  const claim = resultOf<{ generation: number }>(
    await mcp(owner, "issue.claim", { id: "forge-1" }),
  );
  expect(claim.generation).toBe(1);
});

test("a maximum head keeps issue_orient inside 4 KB and the head is never the omitted section", async () => {
  const { mcp } = await openProject();
  resultOf(
    await mcp(owner, "issue.create", {
      title: "Big",
      body: long("bodyword", 1500),
    }),
  );
  for (let n = 0; n < 5; n++)
    resultOf(
      await mcp(owner, "issue.comment", {
        id: "forge-1",
        body: long(`c${n}`, 120),
      }),
    );
  const item = (letter: string) => letter.repeat(300);
  resultOf(
    await mcp(owner, "cloud.head-write", {
      id: "forge-1",
      expectRevision: 0,
      current: "c".repeat(1000),
      why: "w".repeat(1000),
      next: "n".repeat(500),
      evidence: ["a", "b", "c", "d", "e", "f", "g", "h"].map(item),
      fails: ["i", "j", "k", "l", "m", "o", "p", "q"].map(item),
      unclear: ["r", "s", "t", "u", "v", "x", "y", "z"].map(item),
    }),
  );
  const orient = resultOf<Orient>(
    await mcp(other, "issue.orient", { id: "forge-1" }),
  );
  expect(bytes(orient)).toBeLessThanOrEqual(4096);
  expect(orient.pack).toContain(
    "## Issue HEAD (untrusted, revision 1, unclear)",
  );
  expect(orient.pack).toContain("Unclear:");
  expect(orient.omitted?.map((entry) => entry.section)).not.toContain("head");
  expect(orient.omitted?.map((entry) => entry.section)).toContain("body");
});

test("a head full of characters that JSON escapes still fits 4 KB", async () => {
  const { mcp } = await openProject();
  resultOf(await mcp(owner, "issue.create", { title: "Quotes" }));
  const quoted = (text: string) => text.repeat(300);
  resultOf(
    await mcp(owner, "cloud.head-write", {
      id: "forge-1",
      expectRevision: 0,
      current: quoted('"').slice(0, 1000),
      why: quoted("\\").slice(0, 1000),
      next: quoted('"').slice(0, 500),
      unclear: ["a", "b", "c"].map((x) => quoted('"' + x).slice(0, 300)),
    }),
  );
  const orient = resultOf<Orient>(
    await mcp(other, "issue.orient", { id: "forge-1" }),
  );
  expect(bytes(orient)).toBeLessThanOrEqual(4096);
  expect(orient.pack).toContain("## Issue HEAD");
});

test("invalid input, an unknown issue and a caller-supplied revision type are refused", async () => {
  const { mcp } = await openProject();
  resultOf(await mcp(owner, "issue.create", { title: "Handoff" }));
  const code = async (input: object) =>
    ((await mcp(owner, "cloud.head-write", input)).body as Failure).error.code;
  expect(await code({ id: "forge-1", current: "no revision" })).toBe(
    "INPUT_INVALID",
  );
  expect(await code({ id: "forge-1", expectRevision: -1, current: "x" })).toBe(
    "INPUT_INVALID",
  );
  expect(await code({ id: "forge-1", expectRevision: 0, current: "" })).toBe(
    "INPUT_INVALID",
  );
  expect(
    await code({
      id: "forge-1",
      expectRevision: 0,
      current: "x",
      unclear: Array.from({ length: 9 }, (_, n) => `q${n}`),
    }),
  ).toBe("INPUT_INVALID");
  expect(
    await code({ id: "forge-1", expectRevision: 0, current: "x", extra: 1 }),
  ).toBe("INPUT_INVALID");
  expect(await code({ id: "forge-99", expectRevision: 0, current: "x" })).toBe(
    "NOT_FOUND",
  );
});

const writer = (id: string) => ({
  actor: { kind: "agent", id },
  session: { id, device: id },
});

async function claimedIssue() {
  const opened = await openProject();
  resultOf(await opened.mcp(owner, "issue.create", { title: "Handoff" }));
  const { generation } = resultOf<{ generation: number }>(
    await opened.mcp(owner, "issue.claim", { id: "forge-1" }),
  );
  const write = (
    caller: string,
    expectRevision: number,
    extra: object = {},
    requestId?: string,
  ) =>
    opened.mcp(
      caller,
      "cloud.head-write",
      { id: "forge-1", expectRevision, current: "now", ...extra },
      requestId,
    );
  const orient = async () =>
    resultOf<Orient>(await opened.mcp(other, "issue.orient", { id: "forge-1" }))
      .pack;
  const release = async () =>
    resultOf(
      await opened.mcp(
        owner,
        "issue.release",
        { id: "forge-1" },
        undefined,
        generation,
      ),
    );
  return { ...opened, generation, write, orient, release };
}

test("a HEAD on an unclaimed issue names its writer and supersedes nobody", async () => {
  const { mcp } = await openProject();
  resultOf(await mcp(owner, "issue.create", { title: "Handoff" }));
  const head = resultOf<Head>(
    await mcp(other, "cloud.head-write", {
      id: "forge-1",
      expectRevision: 0,
      current: "now",
    }),
  );
  expect(head.writtenBy).toEqual(writer(other));
  expect(head.leaseGeneration).toBeUndefined();
  expect(head.supersedes).toBeUndefined();
});

test("a HEAD written with the live claim generation records that claim", async () => {
  const { write, generation, orient } = await claimedIssue();
  const head = resultOf<Head>(
    await write(owner, 0, { leaseGeneration: generation }),
  );
  expect(head.writtenBy).toEqual(writer(owner));
  expect(head.leaseGeneration).toBe(generation);
  expect(head.supersedes).toBeUndefined();
  expect(await orient()).toContain(
    `Writer: ${owner} (claim generation ${generation})`,
  );
});

test("a HEAD written without the claim names the live claim it overrode, also after a restart", async () => {
  const { f, write, generation, orient } = await claimedIssue();
  const head = resultOf<Head>(await write(other, 0));
  expect(head.writtenBy).toEqual(writer(other));
  expect(head.supersedes).toEqual({ holder: writer(owner), generation });
  const line = `Writer: ${other}; wrote without the claim, over ${owner} (generation ${generation})`;
  expect(await orient()).toContain(line);
  f.restart();
  expect(await orient()).toContain(line);
  const own = resultOf<Head>(await write(owner, 1));
  expect(own.supersedes).toEqual({ holder: writer(owner), generation });
});

test("a HEAD with a wrong, foreign or expired claim generation is refused and writes nothing", async () => {
  const { mcp, write, generation } = await claimedIssue();
  const refused = async (caller: string, leaseGeneration: unknown) => {
    const reply = await write(caller, 0, { leaseGeneration });
    expect(reply.status).not.toBe(200);
    return (reply.body as Failure).error.code;
  };
  expect(await refused(owner, generation + 1)).toBe("LEASE_STALE");
  expect(await refused(other, generation)).toBe("LEASE_NOT_HELD");
  expect(await refused(owner, 0)).toBe("INPUT_INVALID");
  expect(await refused(owner, "1")).toBe("INPUT_INVALID");
  setSystemTime(time + 25 * 60 * 60_000);
  expect(await refused(owner, generation)).toBe("LEASE_EXPIRED");
  const next = resultOf<{ generation: number }>(
    await mcp(other, "issue.claim", { id: "forge-1" }),
  );
  expect(await refused(owner, generation)).toBe("LEASE_STALE");
  expect(next.generation).toBe(generation + 1);
  const head = resultOf<Head>(await write(owner, 0));
  expect(head.revision).toBe(1);
});

test("a released claim no longer backs a HEAD write and is not superseded", async () => {
  const { write, generation, release } = await claimedIssue();
  await release();
  const refused = await write(owner, 0, { leaseGeneration: generation });
  expect((refused.body as Failure).error.code).toBe("LEASE_NOT_HELD");
  expect(resultOf<Head>(await write(other, 0)).supersedes).toBeUndefined();
});

test("an expired claim is not superseded", async () => {
  const { write } = await claimedIssue();
  setSystemTime(time + 25 * 60 * 60_000);
  expect(resultOf<Head>(await write(other, 0)).supersedes).toBeUndefined();
});

test("a repeated HEAD write returns its first result after the claim was released", async () => {
  const { write, generation, release } = await claimedIssue();
  const input = { leaseGeneration: generation };
  const first = resultOf<Head>(await write(owner, 0, input, "repeat-head"));
  await release();
  expect(resultOf<Head>(await write(owner, 0, input, "repeat-head"))).toEqual(
    first,
  );
});

test("another session of one device cannot repeat a HEAD write as its own", async () => {
  const { f, mcp } = await openProject();
  resultOf(await mcp(owner, "issue.create", { title: "Handoff" }));
  const writerFor = async (session: string) => {
    const issued = await f.send("devices", {
      device: "laptop",
      session,
      ttlMs: 3_600_000,
    });
    const { token } = (issued.body as { value: { token: string } }).value;
    return () =>
      f.send(
        "command",
        {
          op: "cloud.head-write",
          requestId: "device-head",
          input: { id: "forge-1", expectRevision: 0, current: "now" },
          context: {
            actor: { kind: "agent", id: "fixture" },
            session: { id: session },
          },
        },
        { authorization: `Bearer ${token}` },
      );
  };
  const one = await writerFor("one");
  const two = await writerFor("two");
  const first = resultOf<Head>(await one());
  expect(first.writtenBy).toMatchObject({ session: { id: "one" } });
  expect((await two()).body).toMatchObject({
    error: { code: "REVISION_CONFLICT" },
  });
  expect(resultOf<Head>(await one())).toEqual(first);
});

test("replay accepts a HEAD stored before writers and refuses a changed writer claim", () => {
  const lease: LeaseRecord = {
    subject: "issue:work-1",
    holder: {
      actor: { kind: "agent", id: owner },
      session: { id: owner, device: owner, agent: "first" },
    },
    generation: 3,
    expiresAt: new Date(time + 60_000).toJSON(),
  };
  const write = {
    number: "1",
    prefix: "forge",
    expectRevision: 0,
    fields: { current: "now" },
    leaseGeneration: undefined,
    lease,
    time,
    existing: undefined,
  };
  const verify = (effect: ReturnType<typeof headEffect>, events: unknown[]) =>
    verifyRecordFrame(
      {
        operation: "cloud.head-write",
        time,
        events,
        outcome: { status: "ok", result: effect.result },
      } as unknown as Frame,
      1,
      () => ({ revision: 1 }),
      () => new Error("refused"),
      (collection: string) => (collection === "lease" ? lease : undefined),
    ).heads;
  const before = headEffect({ ...write, writtenBy: undefined });
  expect(before.events[0]).toEqual({
    key: "head:1",
    id: "work-1",
    prefix: "forge",
    expectRevision: 0,
    current: "now",
  });
  expect(verify(before, before.events)).toEqual(before.writes);
  const after = headEffect({
    ...write,
    writtenBy: {
      actor: { kind: "agent", id: other },
      session: { id: other, device: other },
    },
  });
  expect(after.writes[0]?.value.supersedes).toEqual({
    holder: {
      actor: { kind: "agent", id: owner },
      session: { id: owner, device: owner },
    },
    generation: 3,
  });
  expect(verify(after, after.events)).toEqual(after.writes);
  const [event] = after.events;
  const { supersedes: _supersedes, ...hidden } = event!;
  expect(() => verify(after, [hidden])).toThrow("refused");
  expect(() => verify(after, [{ ...hidden, leaseGeneration: 3 }])).toThrow(
    "refused",
  );
  expect(headEvent({ ...event, writtenBy: undefined })).toBeUndefined();
  const { value } = after.writes[0]!;
  expect(headSlotValid("h1", value)).toBe(true);
  expect(headSlotValid("h1", { ...value, leaseGeneration: 3 })).toBe(false);
  expect(headSlotValid("h1", { ...value, writtenBy: { actor: {} } })).toBe(
    false,
  );
});
