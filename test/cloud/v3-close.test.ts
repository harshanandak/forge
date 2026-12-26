import { timingSafeEqual } from "node:crypto";
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import { canonicalJson, digestValue } from "../../src/core/config/pointer.ts";
import { writableStore } from "../../cloud/src/store.ts";
import {
  PAGE_BYTES,
  appendV3Frames,
  readV3Value,
} from "../../cloud/src/v3-store.ts";
import {
  guardFixture,
  newKey,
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
const env = {
  FORGE_CLOUD_PROJECT: "a",
  FORGE_CLOUD_ID_PREFIX: "forge",
  GITHUB_REPOSITORY: "acme/forge",
  GITHUB_REPOSITORY_ID: "42",
  GITHUB_MERGE_POLICY: JSON.stringify({
    project: "a",
    repositoryId: 42,
    baseBranch: "main",
    version: "1",
    producer: {
      repositoryId: 42,
      appId: 15368,
      workflowId: 99,
      workflowPath: ".github/workflows/ci.yml",
      workflowDigest: "a".repeat(64),
    },
    requiredChecks: ["CI Gate"],
  }),
  ADMIN_TOKEN: newKey(),
};
const actor = { kind: "agent", id: "fixture" } as const;
const session = { id: "fixture" } as const;
const held = { actor, session, leaseGeneration: 1 };

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Fixture = ReturnType<typeof guardFixture>;
type Answer = { status: number; text: string };
type Token = { id: string; token: string };
type Json = Record<string, unknown>;
type Backend = Awaited<ReturnType<typeof open>>;

const bodyOf = (answer: Answer) => JSON.parse(answer.text) as Json;
const errorOf = (answer: Answer) =>
  bodyOf(answer).error as
    { code?: string; message?: string; reasonId?: string } | undefined;
const resultOf = (answer: Answer) => bodyOf(answer).result as Json;
const itemsOf = (answer: Answer) =>
  (resultOf(answer).items as { id: string }[]).map(({ id }) => id);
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

async function open(kind: "v2" | "v3") {
  const f = guardFixture({ ...env });
  if (kind === "v2") f.restart(false);
  else expect((await f.send(probe, {})).status).toBe(200);
  const token = await issue(f);
  const run = (body: object): Promise<Answer> =>
    f.sendText("command", body, bearer(token));
  const restart = () => f.restart(kind === "v3");
  return { kind, f, token, run, restart };
}

const create = (requestId = "create", title = "Before") => ({
  op: "issue.create",
  requestId,
  input: { title },
  context: { actor },
});
const claim = (id = "forge-1", requestId = `claim-${id}`) => ({
  op: "issue.claim",
  requestId,
  input: { id, ttlSeconds: 60 },
  context: { actor, session },
});
const close = (requestId: string, input: object) => ({
  op: "issue.close",
  requestId,
  input,
  context: held,
});
const show = (id: string, requestId = `show-${id}`) => ({
  op: "issue.show",
  requestId,
  input: { id },
  context: { actor },
});
const release = (id: string, requestId = `release-${id}`) => ({
  op: "issue.release",
  requestId,
  input: { id },
  context: held,
});
const read = (op: string, requestId: string, input: object = {}) => ({
  op,
  requestId,
  input,
  context: { actor },
});

async function pair() {
  const [v2, v3] = [await open("v2"), await open("v3")];
  return { v2, v3 };
}

async function createAndClaimBoth(backends: { v2: Backend; v3: Backend }) {
  for (const backend of [backends.v2, backends.v3]) {
    expect((await backend.run(create())).status).toBe(200);
    expect((await backend.run(claim())).status).toBe(200);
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

async function sameRead(
  v2: Backend,
  v3: Backend,
  call: object,
): Promise<Answer> {
  const expected = await v2.run(call);
  const actual = await v3.run(call);
  expect(actual.status).toBe(expected.status);
  expect(bodyOf(actual)).toEqual(bodyOf(expected));
  return actual;
}

async function sameRepairedAnswer(
  v2: Backend,
  v3: Backend,
  call: object,
): Promise<Answer> {
  const first = await sameAnswer(v2, v3, call);
  expect(await v3.run(call)).toEqual(await v2.run(call));
  expect(await v3.run(call)).toEqual(first);
  return first;
}

async function drainCheckpoint(f: Fixture) {
  let more = true;
  while (more) {
    const reply = await f.send(`${probe}/checkpoint`, {});
    expect(reply.status).toBe(200);
    more = (reply.body as { value: { more: boolean } }).value.more;
  }
}

const commitCount = ({ db }: Fixture) =>
  db
    .query<{ n: number }, []>("SELECT count(*) AS n FROM cloud_v3_commits")
    .get()!.n;

function storedRecord(f: Fixture, key: string) {
  const db = writableStore(f.storage);
  const image = recovered(db, f.seal());
  return readV3Value(db, image, "record", key) as Json | undefined;
}

const seedValue = (n: number, over: Json = {}) => ({
  id: `work-${n}`,
  prefix: "forge",
  title: `Issue ${n}`,
  status: "open",
  labels: [],
  dependsOn: [],
  createdAt: new Date(time).toISOString(),
  ...over,
});
const seedFrame = (n: number, value: Json, revision = 1) => ({
  operation: "fixture.put",
  time,
  events: [{ key: `r${n}`, revision, value }],
  changes: [{ key: `r${n}`, value: { revision, value } }],
});
async function seed(f: Fixture, rows: readonly { n: number; over?: Json }[]) {
  const frames = rows.map(({ n, over }) => seedFrame(n, seedValue(n, over)));
  const reply = await f.send(`${probe}/commits`, { frames });
  expect(reply.status).toBe(200);
}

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

test("a plain close matches v2 byte for byte, keeps the lease and re-closes with the reason kept or replaced", async () => {
  const { v2, v3 } = await pair();
  using _v2 = v2.f.db;
  using _v3 = v3.f.db;
  await createAndClaimBoth({ v2, v3 });
  const first = await sameRepairedAnswer(
    v2,
    v3,
    close("close-one", {
      id: "forge-1",
      withoutReceipt: "manual close",
      reason: "done",
    }),
  );
  expect(first.status).toBe(200);
  expect(resultOf(first)).toMatchObject({
    id: "forge-1",
    status: "closed",
    revision: 2,
    withoutReceipt: "manual close",
  });
  expect(resultOf(first).lease).toMatchObject({ generation: 1 });
  expect(storedRecord(v3.f, "r1")).toMatchObject({ closeReason: "done" });
  await sameRepairedAnswer(
    v2,
    v3,
    close("close-two", { id: "forge-1", withoutReceipt: "again" }),
  );
  expect(storedRecord(v3.f, "r1")).toMatchObject({
    status: "closed",
    withoutReceipt: "again",
    closeReason: "done",
  });
  await sameRepairedAnswer(
    v2,
    v3,
    close("close-three", {
      id: "forge-1",
      withoutReceipt: "third",
      reason: "replaced",
    }),
  );
  expect(storedRecord(v3.f, "r1")).toMatchObject({
    withoutReceipt: "third",
    closeReason: "replaced",
  });
  for (const [op, requestId] of [
    ["issue.show", "show-after"],
    ["issue.list", "list-after"],
    ["issue.ready", "ready-after"],
    ["issue.blocked", "blocked-after"],
    ["issue.stale", "stale-after"],
  ] as const) {
    const call =
      op === "issue.show" ? show("forge-1", requestId) : read(op, requestId);
    expect((await sameRead(v2, v3, call)).status).toBe(200);
  }
});

test("a close whose reason is 1,500 astral code points matches v2 and survives cold recovery", async () => {
  const { v2, v3 } = await pair();
  using _v2 = v2.f.db;
  using _v3 = v3.f.db;
  await createAndClaimBoth({ v2, v3 });
  const wide = "😀".repeat(1500);
  const input = { id: "forge-1", withoutReceipt: "manual", reason: wide };
  const first = await sameRepairedAnswer(v2, v3, close("close-astral", input));
  expect(first.status).toBe(200);
  expect(storedRecord(v3.f, "r1")).toMatchObject({ closeReason: wide });
  await drainCheckpoint(v3.f);
  v3.restart();
  expect(await v3.run(close("close-astral", input))).toEqual(first);
});

const plainCases: [string, object][] = [
  ["receipt", { id: "forge-1", receipt: "local" }],
  ["no-proof", { id: "forge-1" }],
  ["reason-only", { id: "forge-1", reason: "why" }],
  ["bad-shape", { id: "forge-1", extra: true }],
  [
    "generation-in-input",
    { id: "forge-1", withoutReceipt: "manual", leaseGeneration: 2 },
  ],
  ["bad-id", { id: "bad", withoutReceipt: "manual" }],
  ["unknown-prefix", { id: "zzz-1", withoutReceipt: "manual" }],
  ["missing", { id: "forge-99", withoutReceipt: "manual" }],
  ["empty-without", { id: "forge-1", withoutReceipt: "" }],
  ["blank-without", { id: "forge-1", withoutReceipt: "  " }],
  ["bad-reason", { id: "forge-1", withoutReceipt: "manual", reason: 5 }],
];

for (const [name, input] of plainCases)
  test(`the plain close refusal ${name} matches v2 on the first reply and on replay`, async () => {
    const { v2, v3 } = await pair();
    using _v2 = v2.f.db;
    using _v3 = v3.f.db;
    await createAndClaimBoth({ v2, v3 });
    const reply = await sameRepairedAnswer(
      v2,
      v3,
      close(`plain-${name}`, input),
    );
    expect(reply.status).toBeGreaterThanOrEqual(400);
    if (name === "missing")
      expect(errorOf(reply)?.message).toBe("Issue forge-99 was not found");
  });

const prCases: [string, object][] = [
  ["bad-pr", { id: "forge-1", pr: 0 }],
  ["mixed-pr", { id: "forge-1", pr: 490, withoutReceipt: "manual" }],
  ["receipt-pr", { id: "forge-1", pr: 490, receipt: "local" }],
  ["missing-pr", { id: "forge-99", pr: 490 }],
  ["bad-id-pr", { id: "bad", pr: 490 }],
];

for (const [name, input] of prCases)
  test(`the PR close refusal ${name} matches v2 on the first reply and on replay`, async () => {
    const { v2, v3 } = await pair();
    using _v2 = v2.f.db;
    using _v3 = v3.f.db;
    await createAndClaimBoth({ v2, v3 });
    const reply = await sameRepairedAnswer(v2, v3, close(`pr-${name}`, input));
    expect(reply.status).toBeGreaterThanOrEqual(400);
    if (name === "missing-pr")
      expect(errorOf(reply)?.message).toBe("Issue was not found");
  });

test("the PR form refuses a delivery mismatch with v2's reason and records no frame", async () => {
  const { v2, v3 } = await pair();
  using _v2 = v2.f.db;
  using _v3 = v3.f.db;
  await createAndClaimBoth({ v2, v3 });
  const before = commitCount(v3.f);
  const reply = await sameRepairedAnswer(
    v2,
    v3,
    close("delivery-mismatch", { id: "forge-1", pr: 490 }),
  );
  expect([reply.status, errorOf(reply)?.code]).toEqual([400, "INPUT_INVALID"]);
  expect(errorOf(reply)).toMatchObject({
    message: "Newest delivery must name the admitted repository and PR",
    reasonId: "receipt.delivery_mismatch",
  });
  expect(commitCount(v3.f)).toBe(before);
});

test("the PR form of an already closed issue is an unrecorded v2 conflict", async () => {
  const { v2, v3 } = await pair();
  using _v2 = v2.f.db;
  using _v3 = v3.f.db;
  await createAndClaimBoth({ v2, v3 });
  expect(
    (
      await sameAnswer(
        v2,
        v3,
        close("plain-first", { id: "forge-1", withoutReceipt: "manual" }),
      )
    ).status,
  ).toBe(200);
  const before = commitCount(v3.f);
  const reply = await sameRepairedAnswer(
    v2,
    v3,
    close("pr-after-close", { id: "forge-1", pr: 490 }),
  );
  expect([reply.status, errorOf(reply)?.code, errorOf(reply)?.message]).toEqual(
    [409, "INPUT_CONFLICT", "Issue is already closed"],
  );
  expect(commitCount(v3.f)).toBe(before);
});

test("a stale lease gives RECEIPT_REQUIRED for a bare id and the v2 lease refusal for the other forms", async () => {
  const { v2, v3 } = await pair();
  using _v2 = v2.f.db;
  using _v3 = v3.f.db;
  await createAndClaimBoth({ v2, v3 });
  for (const backend of [v2, v3])
    expect((await backend.run(release("forge-1"))).status).toBe(200);
  const bare = await sameRepairedAnswer(
    v2,
    v3,
    close("stale-bare", { id: "forge-1" }),
  );
  expect([bare.status, errorOf(bare)?.code]).toEqual([400, "RECEIPT_REQUIRED"]);
  for (const [name, input, code] of [
    ["plain", { id: "forge-1", withoutReceipt: "manual" }, "LEASE_NOT_HELD"],
    ["pr", { id: "forge-1", pr: 490 }, "LEASE_STALE"],
  ] as const) {
    const reply = await sameRepairedAnswer(
      v2,
      v3,
      close(`stale-${name}`, input),
    );
    expect(reply.status).toBeGreaterThanOrEqual(400);
    expect(errorOf(reply)?.code).toBe(code);
  }
});

test("a wrong lease generation refuses both forms with LEASE_STALE", async () => {
  const { v2, v3 } = await pair();
  using _v2 = v2.f.db;
  using _v3 = v3.f.db;
  await createAndClaimBoth({ v2, v3 });
  for (const [name, input] of [
    ["plain", { id: "forge-1", withoutReceipt: "manual" }],
    ["pr", { id: "forge-1", pr: 490 }],
  ] as const) {
    const call = {
      ...close(`generation-${name}`, input),
      context: { ...held, leaseGeneration: 2 },
    };
    const reply = await sameRepairedAnswer(v2, v3, call);
    expect(errorOf(reply)?.code).toBe("LEASE_STALE");
  }
});

test("recorded refusals and closes append one frame, unrecorded refusals append none, and replays append none", async () => {
  const backend = await open("v3");
  using _db = backend.f.db;
  expect((await backend.run(create())).status).toBe(200);
  expect((await backend.run(claim())).status).toBe(200);
  expect(commitCount(backend.f)).toBe(2);
  expect(
    (await backend.run(close("mismatch", { id: "forge-1", pr: 490 }))).status,
  ).toBe(400);
  expect(commitCount(backend.f)).toBe(2);
  expect((await backend.run(close("no-proof", { id: "forge-1" }))).status).toBe(
    400,
  );
  expect(commitCount(backend.f)).toBe(2);
  expect(
    (
      await backend.run(
        close("missing", { id: "forge-99", withoutReceipt: "m" }),
      )
    ).status,
  ).toBe(404);
  expect(commitCount(backend.f)).toBe(3);
  expect(
    (
      await backend.run(
        close("missing", { id: "forge-99", withoutReceipt: "m" }),
      )
    ).status,
  ).toBe(404);
  expect(commitCount(backend.f)).toBe(3);
  expect(
    (await backend.run(close("closed", { id: "forge-1", withoutReceipt: "m" })))
      .status,
  ).toBe(200);
  expect(commitCount(backend.f)).toBe(4);
  expect(
    (await backend.run(close("closed", { id: "forge-1", withoutReceipt: "m" })))
      .status,
  ).toBe(200);
  expect(commitCount(backend.f)).toBe(4);
  expect(
    (await backend.run(close("closed-pr", { id: "forge-1", pr: 490 }))).status,
  ).toBe(409);
  expect(commitCount(backend.f)).toBe(4);
});

test("a dependency seeded through fixture.put unblocks its dependent once closed", async () => {
  const backend = await open("v3");
  using _db = backend.f.db;
  expect((await backend.run(create())).status).toBe(200);
  await seed(backend.f, [{ n: 2, over: { dependsOn: ["work-1"] } }]);
  const before = await backend.run(read("issue.ready", "ready-before"));
  expect(itemsOf(before)).not.toContain("forge-2");
  expect(
    itemsOf(await backend.run(read("issue.blocked", "blocked-before"))),
  ).toContain("forge-2");
  expect((await backend.run(claim())).status).toBe(200);
  expect(
    (
      await backend.run(
        close("dependency", { id: "forge-1", withoutReceipt: "done" }),
      )
    ).status,
  ).toBe(200);
  expect(
    itemsOf(await backend.run(read("issue.ready", "ready-after"))),
  ).toContain("forge-2");
  expect(
    itemsOf(await backend.run(read("issue.blocked", "blocked-after"))),
  ).not.toContain("forge-2");
});

test("claiming a closed issue is refused as v2 refuses it", async () => {
  const { v2, v3 } = await pair();
  using _v2 = v2.f.db;
  using _v3 = v3.f.db;
  await createAndClaimBoth({ v2, v3 });
  expect(
    (
      await sameAnswer(
        v2,
        v3,
        close("claim-close", { id: "forge-1", withoutReceipt: "manual" }),
      )
    ).status,
  ).toBe(200);
  const reply = await sameAnswer(v2, v3, claim("forge-1", "claim-closed"));
  expect(reply.status).toBeGreaterThanOrEqual(400);
});

test("cold recovery re-derives a close and a recorded refusal and replays both", async () => {
  const backend = await open("v3");
  using _db = backend.f.db;
  expect((await backend.run(create())).status).toBe(200);
  expect((await backend.run(claim())).status).toBe(200);
  const closed = await backend.run(
    close("cold-close", {
      id: "forge-1",
      withoutReceipt: "manual",
      reason: "cold",
    }),
  );
  expect(closed.status).toBe(200);
  const refused = await backend.run(
    close("cold-missing", { id: "forge-99", withoutReceipt: "manual" }),
  );
  expect(refused.status).toBe(404);
  await drainCheckpoint(backend.f);
  backend.restart();
  expect(
    await backend.run(
      close("cold-close", {
        id: "forge-1",
        withoutReceipt: "manual",
        reason: "cold",
      }),
    ),
  ).toEqual(closed);
  expect(
    await backend.run(
      close("cold-missing", { id: "forge-99", withoutReceipt: "manual" }),
    ),
  ).toEqual(refused);
  expect(storedRecord(backend.f, "r1")).toMatchObject({
    status: "closed",
    closeReason: "cold",
  });
});

test("portable restore re-derives a close, a NOT_FOUND refusal and an INVALID_ID refusal", async () => {
  const backend = await open("v3");
  using _source = backend.f.db;
  expect((await backend.run(create())).status).toBe(200);
  expect((await backend.run(claim())).status).toBe(200);
  expect(
    (
      await backend.run(
        close("portable-close", { id: "forge-1", withoutReceipt: "manual" }),
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await backend.run(
        close("portable-missing", { id: "forge-99", withoutReceipt: "m" }),
      )
    ).status,
  ).toBe(404);
  expect(
    (
      await backend.run(
        close("portable-bad", { id: "bad", withoutReceipt: "m" }),
      )
    ).status,
  ).toBe(400);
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
  expect(readV3Value(db, image, "record", "r1")).toMatchObject({
    status: "closed",
    withoutReceipt: "manual",
  });
});

type Tamper = [string, (frame: Json) => void];

const tampers: Tamper[] = [
  [
    "event",
    (frame) => {
      (frame.events as Json[])[0]!.withoutReceipt = "forged";
    },
  ],
  [
    "change",
    (frame) => {
      const change = (frame.changes as Json[])[0]!;
      (change.value as Json).value = {
        ...((change.value as Json).value as Json),
        status: "open",
      };
    },
  ],
  [
    "result digest",
    (frame) => {
      const outcome = frame.outcome as Json;
      delete outcome.result;
      outcome.resultDigest = digestValue("tampered");
    },
  ],
];

for (const [name, edit] of tampers)
  test(`recovery refuses a close frame with a forged ${name}`, async () => {
    const backend = await open("v3");
    using _db = backend.f.db;
    expect((await backend.run(create())).status).toBe(200);
    expect((await backend.run(claim())).status).toBe(200);
    expect(
      (
        await backend.run(
          close("forge-close", { id: "forge-1", withoutReceipt: "manual" }),
        )
      ).status,
    ).toBe(200);
    tamper(backend.f, 3, edit);
    backend.restart();
    const reply = await backend.f.send(probe);
    expect([
      reply.status,
      (reply.body as { error?: { code?: string } }).error?.code,
    ]).toEqual([503, "UNAVAILABLE"]);
  });

test("an oversize close frame is refused at append with STORAGE_LIMIT_EXCEEDED", async () => {
  const backend = await open("v3");
  using _db = backend.f.db;
  const db = writableStore(backend.f.storage);
  const seal = backend.f.seal();
  const image = recovered(db, seal);
  const frame = {
    operation: "issue.close",
    time,
    events: [{ pad: "x".repeat(PAGE_BYTES) }],
  };
  let thrown: unknown;
  try {
    appendV3Frames(db, seal, [frame], () => image);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toMatchObject({ error: { code: "STORAGE_LIMIT_EXCEEDED" } });
});

test("the PR form makes no policy or GitHub call", async () => {
  const backend = await open("v3");
  using _db = backend.f.db;
  expect((await backend.run(create())).status).toBe(200);
  expect((await backend.run(claim())).status).toBe(200);
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
    calls++;
    return original(...args);
  }) as typeof fetch;
  try {
    const reply = await backend.run(
      close("pr-spy", { id: "forge-1", pr: 490 }),
    );
    expect([
      reply.status,
      errorOf(reply)?.code,
      errorOf(reply)?.reasonId,
    ]).toEqual([400, "INPUT_INVALID", "receipt.delivery_mismatch"]);
  } finally {
    globalThis.fetch = original;
  }
  expect(calls).toBe(0);
});
