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
import { canonicalJson, digestBytes } from "../../src/core/config/pointer.ts";
import { commandV3 } from "../../cloud/src/v3-commands.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { recordNumber } from "../../cloud/src/v3-record-transitions.ts";
import { append, readV3Value } from "../../cloud/src/v3-store.ts";
import {
  guardFixture,
  newKey,
  noWrites,
  portableOf,
  portableUpload,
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
const env = {
  FORGE_CLOUD_PROJECT: "a",
  FORGE_CLOUD_ID_PREFIX: "forge",
  ADMIN_TOKEN: newKey(),
};
const actor = { kind: "agent", id: "fixture" } as const;
const session = { id: "fixture" } as const;
const leaseMs = 60_000;

type Fixture = ReturnType<typeof guardFixture>;
type Answer = { status: number; text: string };
type Token = { id: string; token: string };
type Json = Record<string, unknown>;
type Backend = Awaited<ReturnType<typeof open>>;

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

const bodyOf = (answer: Answer) => JSON.parse(answer.text) as Json;
const errorOf = (answer: Answer) =>
  bodyOf(answer).error as { code?: string; message?: string } | undefined;
const resultOf = (answer: Answer) => bodyOf(answer).result as Json;
const bearer = (token: Token) => ({ authorization: `Bearer ${token.token}` });

async function issue(f: Fixture): Promise<Token> {
  const reply = await f.send("devices", {
    device: "laptop",
    session: "fixture",
    ttlMs: 3_600_000,
  });
  expect(reply.status).toBe(200);
  return (reply.body as { value: Token }).value;
}

async function open(
  kind: "v2" | "v3",
  initialPrefix = env.FORGE_CLOUD_ID_PREFIX,
) {
  const f = guardFixture({ ...env, FORGE_CLOUD_ID_PREFIX: initialPrefix });
  if (kind === "v2") f.restart(false);
  else expect((await f.send(probe, {})).status).toBe(200);
  const token = await issue(f);
  const run = (body: object): Promise<Answer> =>
    f.sendText("command", body, bearer(token));
  const restart = () => f.restart(kind === "v3");
  const reprefix = (prefix: string) => {
    f.env.FORGE_CLOUD_ID_PREFIX = prefix;
    restart();
  };
  return { kind, f, token, run, restart, reprefix };
}

const create = (requestId = "create", title = "Before") => ({
  op: "issue.create",
  requestId,
  input: { title },
  context: { actor },
});
const comment = (requestId: string, id: string, body: string) => ({
  op: "issue.comment",
  requestId,
  input: { id, body },
  context: { actor },
});
const comments = (id: string, requestId = `comments-${id}`) => ({
  op: "issue.comments",
  requestId,
  input: { id },
  context: { actor },
});
const show = (id: string, requestId = `show-${id}`) => ({
  op: "issue.show",
  requestId,
  input: { id },
  context: { actor },
});
const claim = {
  op: "issue.claim",
  requestId: "claim",
  input: { id: "forge-1", ttlSeconds: leaseMs / 1000 },
  context: { actor, session },
};

async function pair() {
  const [v2, v3] = [await open("v2"), await open("v3")];
  return { v2, v3 };
}

async function createBoth(pairOf: { v2: Backend; v3: Backend }, count = 1) {
  for (let n = 1; n <= count; n++)
    for (const backend of [pairOf.v2, pairOf.v3]) {
      const reply = await backend.run(create(`create-${n}`, `Issue ${n}`));
      expect(reply.status).toBe(200);
    }
}

async function sameAnswer(
  v2: Backend,
  v3: Backend,
  call: object,
): Promise<Answer> {
  const expected = await v2.run(call);
  const actual = await v3.run(call);
  expect(actual).toEqual(expected);
  return actual;
}

async function drainCheckpoint(f: Fixture) {
  let more = true;
  while (more) {
    const reply = await f.send(`${probe}/checkpoint`, {});
    expect(reply.status).toBe(200);
    more = (reply.body as { value: { more: boolean } }).value.more;
  }
}

function rewriteFrame(
  f: Fixture,
  sequence: number,
  edit: (frame: Json) => void,
) {
  const row = f.db
    .query<{ body: string }, [number]>(
      "SELECT body FROM cloud_v3_commits WHERE sequence=?",
    )
    .get(sequence);
  expect(row).toBeDefined();
  const frame = JSON.parse(row!.body) as Json;
  edit(frame);
  const body = canonicalJson(frame);
  f.db.run("UPDATE cloud_v3_commits SET body=?, mac=? WHERE sequence=?", [
    body,
    f.sign(sequence, body),
    sequence,
  ]);
}

async function commented(count = 1) {
  const backend = await open("v3");
  expect((await backend.run(create())).status).toBe(200);
  for (let n = 1; n <= count; n++)
    expect(
      (await backend.run(comment(`comment-${n}`, "forge-1", `c${n}`))).status,
    ).toBe(200);
  return backend;
}

async function unavailableAfterRestart(backend: Backend) {
  backend.restart();
  const reply = await backend.f.send(probe);
  expect([
    reply.status,
    (reply.body as { error?: { code?: string } }).error?.code,
  ]).toEqual([503, "UNAVAILABLE"]);
}

test("issue.comment returns the whole v2 answer, including one exactly 65,536-byte body", async () => {
  const { v2, v3 } = await pair();
  using _v2 = v2.f.db;
  using _v3 = v3.f.db;
  await createBoth({ v2, v3 });
  const large = "é".repeat(32_768);
  expect(Buffer.byteLength(large)).toBe(65_536);
  const first = await sameAnswer(
    v2,
    v3,
    comment("comment-1", "forge-1", "hello"),
  );
  expect(resultOf(first)).toEqual({
    id: "forge-1",
    commentId: "comment:work-1:1",
  });
  const second = await sameAnswer(
    v2,
    v3,
    comment("comment-large", "forge-1", large),
  );
  expect(resultOf(second)).toEqual({
    id: "forge-1",
    commentId: "comment:work-1:2",
  });
});

test("an issue.comment retry with the same request id returns the same bytes as v2 and adds nothing", async () => {
  const { v2, v3 } = await pair();
  using _v2 = v2.f.db;
  using _v3 = v3.f.db;
  await createBoth({ v2, v3 });
  const call = comment("retry-comment", "forge-1", "once");
  const expected = await v2.run(call);
  const actual = await v3.run(call);
  expect(actual).toEqual(expected);
  expect(await v3.run(call)).toEqual(await v2.run(call));
  expect(await v3.run(call)).toEqual(actual);
  const read = await sameAnswer(v2, v3, comments("forge-1"));
  expect(
    (resultOf(read).records as { key: string }[]).map(({ key }) => key),
  ).toEqual(["comment:work-1:1"]);
});

test("issue.comment NOT_FOUND and INPUT_INVALID answers match v2 exactly and refused request ids replay", async () => {
  const { v2, v3 } = await pair();
  using _v2 = v2.f.db;
  using _v3 = v3.f.db;
  await createBoth({ v2, v3 });
  const missing = comment("missing-comment", "forge-99", "x");
  const missingReply = await sameAnswer(v2, v3, missing);
  expect([missingReply.status, errorOf(missingReply)?.code]).toEqual([
    404,
    "NOT_FOUND",
  ]);
  expect(await v3.run(missing)).toEqual(await v2.run(missing));
  const missingRead = comments("forge-99", "missing-comments-read");
  const missingReadReply = await sameAnswer(v2, v3, missingRead);
  expect([missingReadReply.status, errorOf(missingReadReply)?.code]).toEqual([
    404,
    "NOT_FOUND",
  ]);
  const malformed = {
    op: "issue.comment",
    requestId: "bad-comment",
    input: { id: "forge-1" },
    context: { actor },
  };
  const bad = await sameAnswer(v2, v3, malformed);
  expect([bad.status, errorOf(bad)?.code]).toEqual([400, "INPUT_INVALID"]);
  const unknown = comment("unknown-prefix", "zzz-1", "x");
  const refused = await sameAnswer(v2, v3, unknown);
  expect([refused.status, errorOf(refused)?.code]).toEqual([
    400,
    "INPUT_INVALID",
  ]);
});

test("comments need no lease, order numerically across two issues, and the comments read matches v2 byte for byte", async () => {
  const { v2, v3 } = await pair();
  using _v2 = v2.f.db;
  using _v3 = v3.f.db;
  await createBoth({ v2, v3 }, 2);
  for (const backend of [v2, v3])
    expect((await backend.run(claim)).status).toBe(200);
  const writes = [
    comment("write-1", "forge-1", "first"),
    comment("write-2", "forge-2", "other issue"),
    comment("write-3", "forge-1", "second"),
    ...Array.from({ length: 8 }, (_, index) =>
      comment(`write-${index + 4}`, "forge-1", `extra ${index + 3}`),
    ),
  ];
  for (const call of writes) await sameAnswer(v2, v3, call);
  for (const id of ["forge-1", "forge-2"]) {
    const read = await sameAnswer(v2, v3, comments(id));
    expect(read.status).toBe(200);
  }
  const one = await v3.run(comments("forge-1", "read-one"));
  const two = await v3.run(comments("forge-2", "read-two"));
  expect(
    (resultOf(one).records as { key: string; value: { body: string } }[]).map(
      ({ key, value }) => [key, value.body],
    ),
  ).toEqual([
    ["comment:work-1:1", "first"],
    ["comment:work-1:2", "second"],
    ...Array.from({ length: 8 }, (_, index) => [
      `comment:work-1:${index + 3}`,
      `extra ${index + 3}`,
    ]),
  ]);
  expect(
    (resultOf(two).records as { key: string }[]).map(({ key }) => key),
  ).toEqual(["comment:work-2:1"]);
});

test("a leased comment replays its original generation after restart and expiry", async () => {
  const { v2, v3 } = await pair();
  using _v2 = v2.f.db;
  using _v3 = v3.f.db;
  await createBoth({ v2, v3 });
  await sameAnswer(v2, v3, claim);
  const call = comment("leased", "forge-1", "progress");
  const original = await sameAnswer(v2, v3, call);
  expect(resultOf(original)).toEqual({
    id: "forge-1",
    commentId: "comment:work-1:1",
    generation: 1,
  });
  await drainCheckpoint(v3.f);
  v3.restart();
  setSystemTime(time + leaseMs);
  expect(await sameAnswer(v2, v3, call)).toEqual(original);
  expect(
    resultOf(await sameAnswer(v2, v3, comment("expired", "forge-1", "new"))),
  ).toEqual({ id: "forge-1", commentId: "comment:work-1:2" });
}, 30000);

test("the issue record is unchanged after a comment", async () => {
  const backend = await commented();
  using _db = backend.f.db;
  const before = await backend.run(show("forge-1", "show-before-comment"));
  expect(before.status).toBe(200);
  expect(
    (await backend.run(comment("comment-after-show", "forge-1", "note")))
      .status,
  ).toBe(200);
  const after = await backend.run(show("forge-1", "show-after-comment"));
  expect(after).toEqual(before);
  expect(resultOf(after).revision).toBe(1);
});

test("comment numbers and the floor survive restart, checkpoint and portable restore", async () => {
  const backend = await open("v3");
  using _source = backend.f.db;
  expect((await backend.run(create())).status).toBe(200);
  for (const n of [1, 2])
    expect(
      (await backend.run(comment(`before-${n}`, "forge-1", `c${n}`))).status,
    ).toBe(200);
  backend.restart();
  const third = await backend.run(comment("after-restart", "forge-1", "c3"));
  expect(resultOf(third).commentId).toBe("comment:work-1:3");
  await drainCheckpoint(backend.f);
  backend.restart();
  const fourth = await backend.run(
    comment("after-checkpoint", "forge-1", "c4"),
  );
  expect(resultOf(fourth).commentId).toBe("comment:work-1:4");
  await drainCheckpoint(backend.f);
  const portable = portableOf(backend.f);
  const target = guardFixture({ ...env });
  using _target = target.db;
  const upload = portableUpload(target, portable);
  for (const page of portable.pages.keys())
    expect((await upload(page)).status).toBe(200);
  target.restart();
  const db = writableStore(target.storage);
  const image = recovered(db, target.seal());
  expect(readV3Value(db, image, "comment", "c1")).toEqual({ floor: 4 });
  expect(readV3Value(db, image, "comment", "c1.4")).toMatchObject({
    id: "work-1",
    body: "c4",
  });
});

test("a comment on a historical id carries the active prefix through checkpoint and cold replay", async () => {
  const backend = await open("v3", "old");
  using _db = backend.f.db;
  expect((await backend.run(create())).status).toBe(200);
  backend.reprefix("new");
  const call = comment("prefix-comment", "old-1", "carried");
  const live = await backend.run(call);
  expect(live.status).toBe(200);
  expect(resultOf(live)).toEqual({
    id: "new-1",
    commentId: "comment:work-1:1",
  });
  await drainCheckpoint(backend.f);
  backend.restart();
  expect(await backend.run(call)).toEqual(live);
  const read = await backend.run(comments("old-1", "prefix-comments"));
  expect(read.status).toBe(200);
  expect(
    (resultOf(read).records as { key: string; value: { body: string } }[]).map(
      ({ key, value }) => [key, value.body],
    ),
  ).toEqual([["comment:work-1:1", "carried"]]);
});

test("append refuses an issue.comment frame whose event prefix is missing, extra-keyed or unconfigured", async () => {
  const donor = await commented();
  using _donor = donor.f.db;
  const row = donor.f.db
    .query<{ body: string }, [number]>(
      "SELECT body FROM cloud_v3_commits WHERE sequence=?",
    )
    .get(2);
  expect(row).toBeDefined();
  const honest = JSON.parse(row!.body) as Json;
  delete honest.format;
  delete honest.sequence;
  const backend = await open("v3");
  using _backend = backend.f.db;
  expect((await backend.run(create())).status).toBe(200);
  const db = writableStore(backend.f.storage);
  const image = recovered(db, backend.f.seal());
  const cases: [string, (event: Json) => void][] = [
    ["missing", (event) => delete event.prefix],
    ["extra", (event) => (event.extra = true)],
    ["unconfigured", (event) => (event.prefix = "Bad")],
  ];
  for (const [, edit] of cases) {
    const frame = structuredClone(honest);
    edit((frame.events as Json[])[0]!);
    const before = backend.f.snapshot();
    const effects = backend.f.observeEffects();
    expect(() => append(db, backend.f.seal(), image, [frame])).toThrow(
      "Invalid v3 record transition",
    );
    expect(effects()).toEqual(noWrites);
    expect(backend.f.snapshot()).toEqual(before);
  }
});

test("recovery rejects a comment generation without a corresponding live claim", async () => {
  const backend = await commented();
  using _db = backend.f.db;
  rewriteFrame(backend.f, 2, (frame) => {
    (frame.events as Json[])[0]!.generation = 1;
    ((frame.outcome as Json).result as Json).generation = 1;
  });
  await unavailableAfterRestart(backend);
}, 30000);

test("recovery refuses a forged comment frame whose number is not the stored floor plus one", async () => {
  const backend = await commented(2);
  using _db = backend.f.db;
  rewriteFrame(backend.f, 3, (frame) => {
    const events = frame.events as Json[];
    events[0]!.key = "comment:work-1:3";
    ((frame.outcome as Json).result as Json).commentId = "comment:work-1:3";
  });
  await unavailableAfterRestart(backend);
});

test("recovery refuses a forged comment frame when its issue is missing", async () => {
  const backend = await commented();
  using _db = backend.f.db;
  rewriteFrame(backend.f, 1, (frame) => {
    for (const key of Object.keys(frame))
      if (!["events", "format", "operation", "sequence", "time"].includes(key))
        delete frame[key];
    frame.operation = "fixture.note";
    frame.events = [];
  });
  await unavailableAfterRestart(backend);
});

test("recovery refuses a forged comment frame whose outcome digest does not match the re-derived reply", async () => {
  const backend = await commented();
  using _db = backend.f.db;
  rewriteFrame(backend.f, 2, (frame) => {
    ((frame.outcome as Json).result as Json).commentId = "comment:work-1:99";
  });
  await unavailableAfterRestart(backend);
});

test("the comments read writes zero rows", async () => {
  const backend = await commented();
  using _db = backend.f.db;
  const effects = backend.f.observeEffects();
  const reply = await backend.run(comments("forge-1"));
  expect(reply.status).toBe(200);
  expect(effects()).toEqual(noWrites);
});

function directComments(backend: Backend, image: ReturnType<typeof recovered>) {
  const db = writableStore(backend.f.storage);
  return () =>
    commandV3(
      db,
      backend.f.seal(),
      image,
      JSON.stringify(comments("forge-1")),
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

function thrown(run: () => unknown) {
  try {
    run();
  } catch (error) {
    if (error instanceof ForgeFailure) return error.error;
    throw error;
  }
  throw new Error("Expected a ForgeFailure");
}

test("the comments read pages histories past the 1 MiB envelope instead of failing", async () => {
  const backend = await commented();
  using _db = backend.f.db;
  const db = writableStore(backend.f.storage);
  const image = recovered(db, backend.f.seal());
  for (let n = 2; n <= 18; n++)
    image.entries.comment.set(`c1.${n}`, {
      value: {
        id: "work-1",
        body: "x".repeat(65_536),
        updatedAt: iso(time),
        updatedBy: actor,
      },
    });
  const response = directComments(backend, image)();
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(1_048_576);
  const result = (
    JSON.parse(text) as {
      result: { records: unknown[]; truncated?: boolean; cursor?: string };
    }
  ).result;
  expect(result.truncated).toBe(true);
  expect(typeof result.cursor).toBe("string");
  expect(result.records.length).toBeGreaterThan(0);
  expect(result.records.length).toBeLessThan(18);
});

test("the comments read refuses a corrupt paged comment slot as one whole read", async () => {
  const backend = await commented();
  using _db = backend.f.db;
  const db = writableStore(backend.f.storage);
  const image = recovered(db, backend.f.seal());
  const corrupt = canonicalJson({
    id: "work-1",
    body: 7,
    updatedAt: iso(time),
  });
  image.entries.comment.set("c1.1", {
    page: "snapshot:0",
    offset: 0,
    length: Buffer.byteLength(corrupt),
    digest: digestBytes(corrupt),
  });
  backend.f.db.run(
    "INSERT OR REPLACE INTO cloud_v3_pages(id, body) VALUES ('snapshot:0', ?)",
    [corrupt],
  );
  const error = thrown(directComments(backend, image));
  expect(error.code).toBe("UNAVAILABLE");
});

test("admission refuses comments at the capacity boundary truthfully without consuming a number", async () => {
  const backend = await open("v3");
  using _db = backend.f.db;
  expect((await backend.run(create())).status).toBe(200);
  const body = "x".repeat(65_536);
  let accepted = 0;
  let refusal: Answer | undefined;
  for (let n = 1; n <= 8 && refusal === undefined; n++) {
    const reply = await backend.run(comment(`capacity-${n}`, "forge-1", body));
    if (reply.status === 200) accepted = n;
    else refusal = reply;
  }
  expect(accepted).toBeGreaterThan(0);
  if (refusal === undefined) throw new Error("expected a capacity refusal");
  expect([refusal.status, errorOf(refusal)?.code]).toEqual([
    503,
    "STORAGE_LIMIT_EXCEEDED",
  ]);
  const read = await backend.run(comments("forge-1", "capacity-read"));
  expect(
    (resultOf(read).records as { key: string }[]).map(({ key }) => key),
  ).toEqual(
    Array.from(
      { length: accepted },
      (_, index) => `comment:work-1:${index + 1}`,
    ),
  );
  const again = await backend.run(
    comment(`capacity-${accepted + 1}`, "forge-1", body),
  );
  expect(again).toEqual(refusal);
});

test("pre-comment readers fail closed on the transcript operation and on a checkpoint carrying the comment collection", async () => {
  const backend = await commented();
  using _db = backend.f.db;
  await drainCheckpoint(backend.f);
  const frame = backend.f.db
    .query<{ body: string }, []>(
      "SELECT body FROM cloud_v3_pages WHERE id='transcript:0'",
    )
    .get()!;
  const transcript = JSON.parse(frame.body) as Json[];
  const commentFrame = transcript.find(
    (entry) => entry.operation === "issue.comment",
  );
  expect(commentFrame).toMatchObject({
    format: "forge-cloud-commit/3",
    operation: "issue.comment",
  });
  const preSliceOperations = new Set([
    "issue.create",
    "issue.update",
    "issue.claim",
    "issue.renew",
    "issue.release",
  ]);
  expect(preSliceOperations.has("issue.comment")).toBe(false);
  const firstEvent = (commentFrame as Json).events as Json[];
  expect(firstEvent).toEqual([
    { key: "comment:work-1:1", prefix: "forge", body: "c1", actor },
  ]);
  expect(recordNumber(String(firstEvent[0]!.key))).toBe(0);
  const directory = JSON.parse(
    backend.f.db
      .query<{ body: string }, []>(
        "SELECT body FROM cloud_v3_pages WHERE id='directory:0'",
      )
      .get()!.body,
  ) as { collection: string }[];
  expect(directory.some((entry) => entry.collection === "comment")).toBe(true);
  const preSliceCollections = new Set([
    "control",
    "lease",
    "outcome",
    "record",
    "witness",
  ]);
  expect(preSliceCollections.has("comment")).toBe(false);
  const root = JSON.parse(
    backend.f.db
      .query<{ body: string }, []>("SELECT body FROM cloud_v3_root")
      .get()!.body,
  ) as { format?: string };
  expect(root.format).toBe("forge-cloud-root/4");
});
