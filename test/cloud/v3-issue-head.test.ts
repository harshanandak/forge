import { timingSafeEqual } from "node:crypto";
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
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
  ): Promise<Reply> => {
    sequence += 1;
    return f.send(
      "mcp",
      {
        op,
        requestId: `mcp-head-${sequence}`,
        input,
        context: {
          actor: { kind: "agent", id: caller },
          session: { id: caller },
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
