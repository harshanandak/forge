import { timingSafeEqual } from "node:crypto";
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { commandV3 } from "../../cloud/src/v3-commands.ts";
import { listComments } from "../../cloud/src/issue-comments.ts";
import { lazyViews, runCommand } from "../../cloud/src/issue-commands.ts";
import { MAX_SHOW_RESPONSE_BYTES } from "../../cloud/src/issue-read.ts";
import { writableStore } from "../../cloud/src/store.ts";
import {
  guardFixture,
  newKey,
  probe,
  recovered,
} from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

setDefaultTimeout(30_000);

const time = Date.parse("2026-11-20T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const actor = { kind: "agent", id: "fixture" } as const;
const MAX_BODY_CHARS = 65_536;
const env = {
  FORGE_CLOUD_PROJECT: "a",
  FORGE_CLOUD_ID_PREFIX: "forge",
  ADMIN_TOKEN: newKey(),
};

type Fixture = ReturnType<typeof guardFixture>;
type Answer = { status: number; text: string };
type Json = Record<string, unknown>;
type CommentsResult = {
  records: { key: string; value: { id: string; body: string } }[];
  truncated?: boolean;
  cursor?: string;
};

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

const bodyOf = (answer: Answer) => JSON.parse(answer.text) as Json;
const resultOf = (answer: Answer) => bodyOf(answer).result as CommentsResult;
const errorOf = (answer: Answer) =>
  bodyOf(answer).error as { code?: string; message?: string } | undefined;

async function openV3() {
  const f = guardFixture({ ...env });
  expect((await f.send(probe, {})).status).toBe(200);
  const reply = await f.send("devices", {
    device: "laptop",
    session: "fixture",
    ttlMs: 3_600_000,
  });
  expect(reply.status).toBe(200);
  const token = (reply.body as { value: { token: string } }).value.token;
  const run = (body: object): Promise<Answer> =>
    f.sendText("command", body, { authorization: `Bearer ${token}` });
  return { f, token, run };
}

function directV3(
  f: Fixture,
  image: ReturnType<typeof recovered>,
  input: Record<string, unknown>,
  requestId = "comments-page",
) {
  const db = writableStore(f.storage);
  return commandV3(
    db,
    f.seal(),
    image,
    JSON.stringify({
      op: "issue.comments",
      requestId,
      input,
      context: { actor },
    }),
    {
      project: "a",
      device: "laptop",
      principal: ["token", "token-id", "laptop"],
      prefix: "forge",
      expiresAt: time + 3_600_000,
      now: time,
    },
  );
}

function seedMaxComments(
  image: ReturnType<typeof recovered>,
  count: number,
  issueNumber = 1,
) {
  const bodies: string[] = [];
  for (let n = 1; n <= count; n++) {
    const marker = String(n).padStart(2, "0");
    const body = `${marker}:${"x".repeat(MAX_BODY_CHARS - marker.length - 1)}`;
    bodies.push(body);
    image.entries.comment.set(`c${issueNumber}.${n}`, {
      value: {
        id: `work-${issueNumber}`,
        body,
        updatedAt: iso(time + n),
        updatedBy: actor,
      },
    });
  }
  image.entries.comment.set(`c${issueNumber}`, { value: { floor: count } });
  return bodies;
}

function thrownCode(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof ForgeFailure) return error.error.code;
    throw error;
  }
  throw new Error("Expected a ForgeFailure");
}

function openV2() {
  const f = guardFixture({ ...env });
  f.restart(false);
  f.db.run(
    "CREATE TABLE IF NOT EXISTS state_records (namespace TEXT NOT NULL, key TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (namespace, key))",
  );
  f.db.run(
    "CREATE TABLE IF NOT EXISTS state_leases (namespace TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (namespace, subject))",
  );
  const putIssue = (number: number) => {
    const id = `work-${number}`;
    const body = JSON.stringify({
      namespace: "forge/work",
      key: `issue:${id}`,
      revision: 1,
      value: {
        id,
        prefix: "forge",
        title: `Issue ${number}`,
        status: "open",
        labels: [],
        dependsOn: [],
        createdAt: iso(time),
      },
      updatedAt: iso(time),
    });
    f.db.run(
      "INSERT OR REPLACE INTO state_records(namespace,key,revision,body) VALUES ('forge/work',?,1,?)",
      [`issue:${id}`, body],
    );
  };
  const putComment = (
    issueNumber: number,
    n: number | string,
    text: string,
  ) => {
    const id = `work-${issueNumber}`;
    const key = `comment:${id}:${n}`;
    const body = JSON.stringify({
      namespace: "forge/work",
      key,
      revision: 1,
      value: { id, body: text },
      updatedAt: iso(time),
      updatedBy: actor,
    });
    f.db.run(
      "INSERT OR REPLACE INTO state_records(namespace,key,revision,body) VALUES ('forge/work',?,1,?)",
      [key, body],
    );
  };
  const read = (input: Record<string, unknown>) =>
    runCommand(
      JSON.stringify({
        op: "issue.comments",
        requestId: "v2-comments",
        input,
        context: { actor },
      }),
      {
        device: "laptop",
        project: "a",
        principal: ["token", "token-id", "laptop"],
        storage: f.storage,
        idPrefix: "forge",
        now: time,
        recheck: () => {},
        open: () => {
          throw new Error("read must not open writable store");
        },
      },
    ) as Response;
  const readDirect = (input: Record<string, unknown>) =>
    listComments(lazyViews(f.storage), input, time, "forge");
  return { f, putIssue, putComment, read, readDirect };
}

test("v3 reads back all 16 max-size comments across pages under the response cap", async () => {
  const { f, run } = await openV3();
  using _db = f.db;
  expect(
    (
      await run({
        op: "issue.create",
        requestId: "create-1",
        input: { title: "Many comments" },
        context: { actor },
      })
    ).status,
  ).toBe(200);
  const db = writableStore(f.storage);
  const image = recovered(db, f.seal());
  const expected = seedMaxComments(image, 16);

  const collected: { key: string; body: string }[] = [];
  let cursor: string | undefined;
  let pages = 0;
  for (;;) {
    pages += 1;
    expect(pages).toBeLessThanOrEqual(16);
    const response = directV3(
      f,
      image,
      cursor === undefined ? { id: "forge-1" } : { id: "forge-1", cursor },
      `comments-page-${pages}`,
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(
      MAX_SHOW_RESPONSE_BYTES,
    );
    const result = (JSON.parse(text) as { result: CommentsResult }).result;
    expect(result.records.length).toBeGreaterThan(0);
    for (const record of result.records)
      collected.push({ key: record.key, body: record.value.body });
    if (!result.truncated) {
      expect(result.cursor).toBeUndefined();
      break;
    }
    expect(typeof result.cursor).toBe("string");
    cursor = result.cursor;
  }

  expect(pages).toBeGreaterThan(1);
  expect(collected).toEqual(
    expected.map((body, index) => ({
      key: `comment:work-1:${index + 1}`,
      body,
    })),
  );
});

test("v3 keeps small histories unchanged and handles insertion between pages", async () => {
  const { f, run } = await openV3();
  using _db = f.db;
  expect(
    (
      await run({
        op: "issue.create",
        requestId: "create-1",
        input: { title: "Small" },
        context: { actor },
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await run({
        op: "issue.comment",
        requestId: "c-1",
        input: { id: "forge-1", body: "one" },
        context: { actor },
      })
    ).status,
  ).toBe(200);
  const small = await run({
    op: "issue.comments",
    requestId: "small-read",
    input: { id: "forge-1" },
    context: { actor },
  });
  expect(small.status).toBe(200);
  expect(Object.keys(resultOf(small))).toEqual(["records"]);
  expect(resultOf(small).records.map((r) => r.value.body)).toEqual(["one"]);

  expect(
    (
      await run({
        op: "issue.comment",
        requestId: "c-2",
        input: { id: "forge-1", body: "two" },
        context: { actor },
      })
    ).status,
  ).toBe(200);
  const first = await run({
    op: "issue.comments",
    requestId: "page-1",
    input: { id: "forge-1", limit: 1 },
    context: { actor },
  });
  expect(first.status).toBe(200);
  const firstResult = resultOf(first);
  expect(firstResult.truncated).toBe(true);
  expect(typeof firstResult.cursor).toBe("string");
  expect(firstResult.records.map((r) => r.value.body)).toEqual(["one"]);

  expect(
    (
      await run({
        op: "issue.comment",
        requestId: "c-3",
        input: { id: "forge-1", body: "three" },
        context: { actor },
      })
    ).status,
  ).toBe(200);
  const second = await run({
    op: "issue.comments",
    requestId: "page-2",
    input: { id: "forge-1", cursor: firstResult.cursor },
    context: { actor },
  });
  expect(second.status).toBe(200);
  const secondResult = resultOf(second);
  expect(secondResult.truncated).toBeUndefined();
  expect(secondResult.cursor).toBeUndefined();
  expect(secondResult.records.map((r) => r.value.body)).toEqual([
    "two",
    "three",
  ]);
});

test("v3 refuses wrong-issue and malformed comment cursors with INPUT_INVALID", async () => {
  const { f, run } = await openV3();
  using _db = f.db;
  for (const n of [1, 2]) {
    expect(
      (
        await run({
          op: "issue.create",
          requestId: `create-${n}`,
          input: { title: `Issue ${n}` },
          context: { actor },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await run({
          op: "issue.comment",
          requestId: `comment-${n}-1`,
          input: { id: `forge-${n}`, body: `body-${n}` },
          context: { actor },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await run({
          op: "issue.comment",
          requestId: `comment-${n}-2`,
          input: { id: `forge-${n}`, body: `body-${n}-2` },
          context: { actor },
        })
      ).status,
    ).toBe(200);
  }
  const page = await run({
    op: "issue.comments",
    requestId: "issue-1-page",
    input: { id: "forge-1", limit: 1 },
    context: { actor },
  });
  expect(page.status).toBe(200);
  const cursor = resultOf(page).cursor!;
  expect(typeof cursor).toBe("string");

  const wrongIssue = await run({
    op: "issue.comments",
    requestId: "wrong-issue",
    input: { id: "forge-2", cursor },
    context: { actor },
  });
  expect([wrongIssue.status, errorOf(wrongIssue)?.code]).toEqual([
    400,
    "INPUT_INVALID",
  ]);

  for (const bad of [
    "bad",
    "comment:work-1:0",
    "comment:work-1:3",
    "comment:work-1:abc",
    "comment:x:1",
  ]) {
    const reply = await run({
      op: "issue.comments",
      requestId: `bad-${bad}`,
      input: { id: "forge-1", cursor: bad },
      context: { actor },
    });
    expect([reply.status, errorOf(reply)?.code]).toEqual([
      400,
      "INPUT_INVALID",
    ]);
  }
});

test("v3 fits one comment of maximum accepted size including worst-case JSON escaping", async () => {
  const { f, run } = await openV3();
  using _db = f.db;
  expect(
    (
      await run({
        op: "issue.create",
        requestId: "create-1",
        input: { title: "Escaped" },
        context: { actor },
      })
    ).status,
  ).toBe(200);
  const db = writableStore(f.storage);
  const image = recovered(db, f.seal());
  const escaped = "\u0000".repeat(MAX_BODY_CHARS);
  image.entries.comment.set("c1.1", {
    value: {
      id: "work-1",
      body: escaped,
      updatedAt: iso(time),
      updatedBy: actor,
    },
  });
  image.entries.comment.set("c1", { value: { floor: 1 } });

  const response = directV3(f, image, { id: "forge-1" });
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(
    MAX_SHOW_RESPONSE_BYTES,
  );
  const result = (JSON.parse(text) as { result: CommentsResult }).result;
  expect(result.records).toHaveLength(1);
  expect(result.records[0]!.value.body).toBe(escaped);
  expect(result.truncated).toBeUndefined();
});

test("v2 reads back all 16 max-size comments across pages and refuses bad cursors", async () => {
  const v2 = openV2();
  using _db = v2.f.db;
  v2.putIssue(1);
  v2.putIssue(2);
  const expected: string[] = [];
  for (let n = 1; n <= 16; n++) {
    const marker = String(n).padStart(2, "0");
    const body = `${marker}:${"x".repeat(MAX_BODY_CHARS - marker.length - 1)}`;
    expected.push(body);
    v2.putComment(1, n, body);
  }
  v2.putComment(2, 1, "other");

  const collected: { key: string; body: string }[] = [];
  let cursor: string | undefined;
  let pages = 0;
  for (;;) {
    pages += 1;
    expect(pages).toBeLessThanOrEqual(16);
    const response = v2.read(
      cursor === undefined ? { id: "forge-1" } : { id: "forge-1", cursor },
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(
      MAX_SHOW_RESPONSE_BYTES,
    );
    const result = (JSON.parse(text) as { result: CommentsResult }).result;
    expect(result.records.length).toBeGreaterThan(0);
    for (const record of result.records)
      collected.push({ key: record.key, body: record.value.body });
    if (!result.truncated) {
      expect(result.cursor).toBeUndefined();
      break;
    }
    cursor = result.cursor;
  }

  expect(pages).toBeGreaterThan(1);
  expect(collected).toEqual(
    expected.map((body, index) => ({
      key: `comment:work-1:${index + 1}`,
      body,
    })),
  );

  const page1 = v2.readDirect({ id: "forge-1", limit: 1 }) as CommentsResult;
  expect(page1.truncated).toBe(true);
  expect(
    thrownCode(() => v2.readDirect({ id: "forge-2", cursor: page1.cursor })),
  ).toBe("INPUT_INVALID");
  expect(
    thrownCode(() => v2.readDirect({ id: "forge-1", cursor: "bad" })),
  ).toBe("INPUT_INVALID");
});

test("v2 reads a comment imported without a number first and pages past it", () => {
  const v2 = openV2();
  using _db = v2.f.db;
  v2.putIssue(1);
  v2.putComment(1, 1, "numbered");
  v2.putComment(1, "draft", "imported");
  const read = (input: object) =>
    v2.readDirect({ id: "forge-1", ...input }) as CommentsResult;
  const bodies = (page: CommentsResult) =>
    page.records.map((record) => record.value.body);
  expect(bodies(read({}))).toEqual(["imported", "numbered"]);
  const first = read({ limit: 1 });
  expect(bodies(first)).toEqual(["imported"]);
  expect(bodies(read({ cursor: first.cursor }))).toEqual(["numbered"]);
});
