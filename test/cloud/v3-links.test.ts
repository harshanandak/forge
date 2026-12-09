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
import { newestDelivery } from "../../cloud/src/v3-reads.ts";
import { writableStore } from "../../cloud/src/store.ts";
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
const mergePolicy = {
  project: "a",
  repositoryId: 42,
  baseBranch: "main",
  version: "1",
  producer: {
    repositoryId: 42,
    appId: 1,
    workflowId: 2,
    workflowPath: ".github/workflows/merge.yml",
    workflowDigest: "b".repeat(64),
  },
  requiredChecks: ["build"],
};
const env = {
  FORGE_CLOUD_PROJECT: "a",
  FORGE_CLOUD_ID_PREFIX: "forge",
  GITHUB_REPOSITORY: "acme/forge",
  GITHUB_REPOSITORY_ID: "42",
  GITHUB_MERGE_POLICY: JSON.stringify(mergePolicy),
  ADMIN_TOKEN: newKey(),
};
const actor = { kind: "agent", id: "fixture" } as const;
const session = { id: "fixture" } as const;
const held = { actor, session, leaseGeneration: 1 } as const;
const leaseMs = 60_000;
const firstUrl = "https://github.com/acme/forge/pull/1";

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
const claimOf = (id = "forge-1", requestId = "claim") => ({
  op: "issue.claim",
  requestId,
  input: { id, ttlSeconds: leaseMs / 1000 },
  context: { actor, session },
});
const claim = claimOf();
const release = (requestId: string, id = "forge-1") => ({
  op: "issue.release",
  requestId,
  input: { id },
  context: held,
});
const list = (requestId: string) => ({
  op: "issue.list",
  requestId,
  input: {},
  context: { actor },
});
const link = (
  requestId: string,
  input: object = { id: "forge-1", relation: "delivers", url: firstUrl },
  context: object = held,
) => ({
  op: "issue.link",
  requestId,
  input,
  context,
});
const links = (id: string, requestId = `links-${id}`, policy = false) => ({
  op: "issue.links",
  requestId,
  input: { id },
  context: { actor },
  ...(policy ? { includeDeliveryPolicy: true as const } : {}),
});
const close = (requestId: string) => ({
  op: "issue.close",
  requestId,
  input: { id: "forge-1", withoutReceipt: "manual" },
  context: held,
});
const show = (id: string, requestId = `show-${id}`) => ({
  op: "issue.show",
  requestId,
  input: { id },
  context: { actor },
});

async function pair() {
  const [v2, v3] = [await open("v2"), await open("v3")];
  return { v2, v3 };
}

async function createAndClaimBoth(backends: { v2: Backend; v3: Backend }) {
  for (const backend of [backends.v2, backends.v3]) {
    expect((await backend.run(create())).status).toBe(200);
    expect((await backend.run(claim)).status).toBe(200);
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

async function linked(count = 1) {
  const backend = await open("v3");
  expect((await backend.run(create())).status).toBe(200);
  expect((await backend.run(claim)).status).toBe(200);
  for (let n = 1; n <= count; n++)
    expect(
      (
        await backend.run(
          link(`link-${n}`, {
            id: "forge-1",
            relation: n % 2 ? "delivers" : "references",
            url: `https://example.com/${n}`,
          }),
        )
      ).status,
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

test("issue.link returns the whole v2 record and issue.links reads links numerically with the scoped delivery policy", async () => {
  const { v2, v3 } = await pair();
  using _v2 = v2.f.db;
  using _v3 = v3.f.db;
  await createAndClaimBoth({ v2, v3 });
  const inputs = [
    { id: "forge-1", relation: "delivers", url: firstUrl },
    { id: "forge-1", relation: "references", url: "http://h.example/a" },
    {
      id: "forge-1",
      relation: "delivers",
      url: "https://github.com/acme/forge/pull/3",
    },
    ...Array.from({ length: 8 }, (_, index) => ({
      id: "forge-1",
      relation: "references",
      url: `https://e.example/${index + 4}`,
    })),
  ];
  for (const [index, input] of inputs.entries())
    await sameAnswer(v2, v3, link(`write-${index + 1}`, input));
  const read = await sameAnswer(v2, v3, links("forge-1"));
  const records = resultOf(read).records as {
    namespace: string;
    key: string;
    revision: number;
    value: { id: string; relation: string; url: string };
    updatedAt: string;
    updatedBy: unknown;
  }[];
  expect(records.map(({ key }) => key)).toEqual(
    Array.from({ length: 11 }, (_, index) => `link:work-1:${index + 1}`),
  );
  expect(records[0]).toEqual({
    namespace: "forge/work",
    key: "link:work-1:1",
    revision: 1,
    value: { id: "work-1", relation: "delivers", url: firstUrl },
    updatedAt: iso(time),
    updatedBy: actor,
  });
  const withPolicy = await sameAnswer(
    v2,
    v3,
    links("forge-1", "links-policy", true),
  );
  expect(resultOf(withPolicy).deliveryPolicy).toEqual({
    repository: "acme/forge",
    repositoryId: 42,
    baseBranch: "main",
  });
});

test("an issue.link retry with the same request id returns the stored v2 bytes and adds nothing", async () => {
  const { v2, v3 } = await pair();
  using _v2 = v2.f.db;
  using _v3 = v3.f.db;
  await createAndClaimBoth({ v2, v3 });
  const call = link("retry-link");
  const first = await sameAnswer(v2, v3, call);
  expect(await v3.run(call)).toEqual(await v2.run(call));
  expect(await v3.run(call)).toEqual(first);
  const read = await sameAnswer(v2, v3, links("forge-1"));
  expect(
    (resultOf(read).records as { key: string }[]).map(({ key }) => key),
  ).toEqual(["link:work-1:1"]);
});

test("issue.link refusals match v2, no-lease writes no frame, and recorded refusals replay", async () => {
  const { v2, v3 } = await pair();
  using _v2 = v2.f.db;
  using _v3 = v3.f.db;
  for (const backend of [v2, v3])
    expect((await backend.run(create())).status).toBe(200);
  const withoutLease = link("without-lease");
  const refused = await sameAnswer(v2, v3, withoutLease);
  expect([refused.status, errorOf(refused)?.code]).toEqual([
    409,
    "LEASE_NOT_HELD",
  ]);
  expect(commitCount(v3.f)).toBe(1);
  await createAndClaimBoth({ v2, v3 });
  expect(commitCount(v3.f)).toBe(2);
  const cases: [string, object, number, string][] = [
    [
      "bad-url",
      { id: "forge-1", relation: "delivers", url: "ftp://h" },
      400,
      "INPUT_INVALID",
    ],
    [
      "missing",
      { id: "forge-99", relation: "delivers", url: firstUrl },
      404,
      "NOT_FOUND",
    ],
    [
      "missing-bad-url",
      { id: "forge-99", relation: "delivers", url: "ftp://h" },
      404,
      "NOT_FOUND",
    ],
    [
      "unknown-prefix",
      { id: "zzz-1", relation: "delivers", url: firstUrl },
      400,
      "INPUT_INVALID",
    ],
    [
      "malformed",
      { id: "forge-1", relation: "delivers" },
      400,
      "INPUT_INVALID",
    ],
  ];
  for (const [name, input, status, code] of cases) {
    const reply = await sameRepairedAnswer(v2, v3, link(name, input));
    expect([reply.status, errorOf(reply)?.code]).toEqual([status, code]);
  }
  expect(commitCount(v3.f)).toBe(2 + cases.length);
  const retry = await sameAnswer(v2, v3, withoutLease);
  expect(retry.status).toBe(200);
  expect(resultOf(retry).key).toBe("link:work-1:1");
});

test("a closed issue accepts a link exactly as v2 accepts it", async () => {
  const { v2, v3 } = await pair();
  using _v2 = v2.f.db;
  using _v3 = v3.f.db;
  await createAndClaimBoth({ v2, v3 });
  expect((await sameAnswer(v2, v3, close("close-first"))).status).toBe(200);
  const reply = await sameAnswer(v2, v3, link("link-closed"));
  expect(reply.status).toBe(200);
  expect(resultOf(reply).key).toBe("link:work-1:1");
  const read = await sameAnswer(v2, v3, links("forge-1", "links-closed"));
  expect(
    (resultOf(read).records as { key: string }[]).map(({ key }) => key),
  ).toEqual(["link:work-1:1"]);
});

test("link numbers and the floor survive restart, checkpoint and portable restore", async () => {
  const backend = await open("v3");
  using _source = backend.f.db;
  expect((await backend.run(create())).status).toBe(200);
  expect((await backend.run(claim)).status).toBe(200);
  for (const n of [1, 2])
    expect(
      (
        await backend.run(
          link(`before-${n}`, {
            id: "forge-1",
            relation: "delivers",
            url: `https://example.com/${n}`,
          }),
        )
      ).status,
    ).toBe(200);
  backend.restart();
  const third = await backend.run(
    link("after-restart", {
      id: "forge-1",
      relation: "delivers",
      url: "https://example.com/3",
    }),
  );
  expect(resultOf(third).key).toBe("link:work-1:3");
  await drainCheckpoint(backend.f);
  backend.restart();
  const fourth = await backend.run(
    link("after-checkpoint", {
      id: "forge-1",
      relation: "delivers",
      url: "https://example.com/4",
    }),
  );
  expect(resultOf(fourth).key).toBe("link:work-1:4");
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
  expect(readV3Value(db, image, "link", "l1")).toEqual({ floor: 4 });
  expect(readV3Value(db, image, "link", "l1.4")).toMatchObject({
    id: "work-1",
    relation: "delivers",
    url: "https://example.com/4",
  });
});

test("a link on a historical id carries the active prefix through checkpoint and cold replay", async () => {
  const backend = await open("v3", "old");
  using _db = backend.f.db;
  expect((await backend.run(create())).status).toBe(200);
  expect((await backend.run(claimOf("old-1"))).status).toBe(200);
  backend.reprefix("new");
  const call = link("prefix-link", {
    id: "old-1",
    relation: "delivers",
    url: firstUrl,
  });
  const live = await backend.run(call);
  expect(live.status).toBe(200);
  expect(resultOf(live).key).toBe("link:work-1:1");
  await drainCheckpoint(backend.f);
  backend.restart();
  expect(await backend.run(call)).toEqual(live);
  const read = await backend.run(links("old-1", "prefix-links"));
  expect(read.status).toBe(200);
  expect(
    (resultOf(read).records as { key: string }[]).map(({ key }) => key),
  ).toEqual(["link:work-1:1"]);
});

test("append refuses an issue.link frame whose event prefix is missing, extra-keyed or unconfigured", async () => {
  const donor = await linked();
  using _donor = donor.f.db;
  const row = donor.f.db
    .query<{ body: string }, [number]>(
      "SELECT body FROM cloud_v3_commits WHERE sequence=?",
    )
    .get(3);
  expect(row).toBeDefined();
  const honest = JSON.parse(row!.body) as Json;
  delete honest.format;
  delete honest.sequence;
  const backend = await open("v3");
  using _backend = backend.f.db;
  expect((await backend.run(create())).status).toBe(200);
  expect((await backend.run(claim)).status).toBe(200);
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

test("recovery refuses a forged link frame whose number is not the stored floor plus one", async () => {
  const backend = await linked(2);
  using _db = backend.f.db;
  rewriteFrame(backend.f, 4, (frame) => {
    const events = frame.events as Json[];
    events[0]!.key = "link:work-1:3";
    ((frame.outcome as Json).result as Json).key = "link:work-1:3";
  });
  await unavailableAfterRestart(backend);
});

test("recovery refuses a forged link frame whose outcome does not match the re-derived reply", async () => {
  const backend = await linked();
  using _db = backend.f.db;
  rewriteFrame(backend.f, 3, (frame) => {
    ((frame.outcome as Json).result as Json).key = "link:work-1:99";
  });
  await unavailableAfterRestart(backend);
});

test("the links read writes zero rows", async () => {
  const backend = await linked();
  using _db = backend.f.db;
  const effects = backend.f.observeEffects();
  const reply = await backend.run(links("forge-1"));
  expect(reply.status).toBe(200);
  expect(effects()).toEqual(noWrites);
});

function directLinks(backend: Backend, image: ReturnType<typeof recovered>) {
  const db = writableStore(backend.f.storage);
  return () =>
    commandV3(db, backend.f.seal(), image, JSON.stringify(links("forge-1")), {
      project: "a",
      device: "laptop",
      principal: ["token", "token-id", "laptop"],
      prefix: "forge",
      expiresAt: time + 3_600_000,
      now: time,
    });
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

test("the links read refuses a corrupt paged link slot as one whole read", async () => {
  const backend = await linked();
  using _db = backend.f.db;
  const db = writableStore(backend.f.storage);
  const image = recovered(db, backend.f.seal());
  const corrupt = canonicalJson({
    id: "work-1",
    relation: 7,
    url: firstUrl,
    updatedAt: iso(time),
  });
  image.entries.link.set("l1.1", {
    page: "snapshot:0",
    offset: 0,
    length: Buffer.byteLength(corrupt),
    digest: digestBytes(corrupt),
  });
  backend.f.db.run(
    "INSERT OR REPLACE INTO cloud_v3_pages(id, body) VALUES ('snapshot:0', ?)",
    [corrupt],
  );
  const error = thrown(directLinks(backend, image));
  expect(error.code).toBe("UNAVAILABLE");
});

test("newestDelivery returns the highest-numbered delivers link in the evidence shape", async () => {
  const backend = await open("v3");
  using _db = backend.f.db;
  expect((await backend.run(create())).status).toBe(200);
  expect((await backend.run(claim)).status).toBe(200);
  const inputs = [
    ["delivers", "https://github.com/acme/forge/pull/1"],
    ["references", "https://example.com/reference"],
    ["delivers", "https://github.com/acme/forge/pull/3"],
    ["references", "https://example.com/later"],
  ] as const;
  for (const [index, [relation, url]] of inputs.entries())
    expect(
      (
        await backend.run(
          link(`evidence-${index}`, { id: "forge-1", relation, url }),
        )
      ).status,
    ).toBe(200);
  const db = writableStore(backend.f.storage);
  const image = recovered(db, backend.f.seal());
  expect(newestDelivery(image, "work-1")).toEqual({
    key: "link:work-1:3",
    revision: 1,
    value: {
      id: "work-1",
      relation: "delivers",
      url: "https://github.com/acme/forge/pull/3",
    },
  });
  expect(newestDelivery(image, "work-99")).toBeUndefined();
  await drainCheckpoint(backend.f);
  const cold = recovered(db, backend.f.seal());
  expect(newestDelivery(cold, "work-1")?.key).toBe("link:work-1:3");
});

test("checkpoint history carries the internal link event and the link collection", async () => {
  const backend = await linked();
  using _db = backend.f.db;
  await drainCheckpoint(backend.f);
  const frame = backend.f.db
    .query<{ body: string }, []>(
      "SELECT body FROM cloud_v3_pages WHERE id='transcript:0'",
    )
    .get()!;
  const transcript = JSON.parse(frame.body) as Json[];
  const linkFrame = transcript.find(
    (entry) => entry.operation === "issue.link",
  );
  expect(linkFrame).toMatchObject({
    format: "forge-cloud-commit/3",
    operation: "issue.link",
  });
  const firstEvent = (linkFrame as Json).events as Json[];
  expect(firstEvent).toEqual([
    {
      key: "link:work-1:1",
      prefix: "forge",
      relation: "delivers",
      url: "https://example.com/1",
      actor,
    },
  ]);
  const directory = JSON.parse(
    backend.f.db
      .query<{ body: string }, []>(
        "SELECT body FROM cloud_v3_pages WHERE id='directory:0'",
      )
      .get()!.body,
  ) as { collection: string }[];
  expect(directory.some((entry) => entry.collection === "link")).toBe(true);
});

test("a checkpointed successful link outcome replays after cold recovery and reads still answer", async () => {
  const backend = await open("v3");
  using _db = backend.f.db;
  expect((await backend.run(create())).status).toBe(200);
  expect((await backend.run(claim)).status).toBe(200);
  const call = link("checkpointed-link");
  const first = await backend.run(call);
  expect(first.status).toBe(200);
  await drainCheckpoint(backend.f);
  backend.restart();
  expect(await backend.run(call)).toEqual(first);
  expect((await backend.run(show("forge-1", "show-checkpointed"))).status).toBe(
    200,
  );
  expect((await backend.run(list("list-checkpointed"))).status).toBe(200);
});

test("a link replay after release or a later claim generation matches v2 lease-stale behavior", async () => {
  const { v2, v3 } = await pair();
  using _v2 = v2.f.db;
  using _v3 = v3.f.db;
  await createAndClaimBoth({ v2, v3 });
  const call = link("lease-replay");
  const first = await sameAnswer(v2, v3, call);
  expect(first.status).toBe(200);
  await sameAnswer(v2, v3, release("release-link"));
  const released = await sameAnswer(v2, v3, call);
  expect([released.status, errorOf(released)?.code]).toEqual([
    409,
    "LEASE_STALE",
  ]);
  expect(released.text).not.toContain("link:work-1:1");
  await sameAnswer(v2, v3, claimOf("forge-1", "claim-again"));
  const superseded = await sameAnswer(v2, v3, call);
  expect([superseded.status, errorOf(superseded)?.code]).toEqual([
    409,
    "LEASE_STALE",
  ]);
  expect(superseded.text).not.toContain("link:work-1:1");
  expect(await v3.run(call)).toEqual(await v2.run(call));
});

test("interleaved links on two issues keep independent floors, reads and newest deliveries", async () => {
  const { v2, v3 } = await pair();
  using _v2 = v2.f.db;
  using _v3 = v3.f.db;
  for (const backend of [v2, v3]) {
    for (let n = 1; n <= 12; n++)
      expect(
        (await backend.run(create(`create-${n}`, `Issue ${n}`))).status,
      ).toBe(200);
    expect((await backend.run(claimOf("forge-1", "claim-1"))).status).toBe(200);
    expect((await backend.run(claimOf("forge-12", "claim-12"))).status).toBe(
      200,
    );
  }
  const writes = [
    ["one-first", "forge-1", "delivers", "https://example.com/one/1"],
    ["twelve-first", "forge-12", "delivers", "https://example.com/twelve/1"],
    ["one-reference", "forge-1", "references", "https://example.com/one/ref"],
    ["twelve-second", "forge-12", "delivers", "https://example.com/twelve/2"],
    ["one-second", "forge-1", "delivers", "https://example.com/one/2"],
  ] as const;
  for (const [requestId, id, relation, url] of writes) {
    const reply = await sameAnswer(
      v2,
      v3,
      link(requestId, { id, relation, url }),
    );
    expect(reply.status).toBe(200);
  }
  const readOne = await sameAnswer(v2, v3, links("forge-1", "links-one"));
  expect(
    (resultOf(readOne).records as { key: string }[]).map(({ key }) => key),
  ).toEqual(["link:work-1:1", "link:work-1:2", "link:work-1:3"]);
  const readTwelve = await sameAnswer(
    v2,
    v3,
    links("forge-12", "links-twelve"),
  );
  expect(
    (resultOf(readTwelve).records as { key: string }[]).map(({ key }) => key),
  ).toEqual(["link:work-12:1", "link:work-12:2"]);
  const db = writableStore(v3.f.storage);
  const image = recovered(db, v3.f.seal());
  expect(newestDelivery(image, "work-1")?.key).toBe("link:work-1:3");
  expect(newestDelivery(image, "work-12")?.key).toBe("link:work-12:2");
});

test("recorded link refusals replay byte-identically after restart and checkpoint", async () => {
  const { v2, v3 } = await pair();
  using _v2 = v2.f.db;
  using _v3 = v3.f.db;
  await createAndClaimBoth({ v2, v3 });
  const badUrl = link("cold-bad-url", {
    id: "forge-1",
    relation: "delivers",
    url: "ftp://h",
  });
  const missing = link("cold-missing", {
    id: "forge-99",
    relation: "delivers",
    url: firstUrl,
  });
  const badFirst = await sameRepairedAnswer(v2, v3, badUrl);
  const missingFirst = await sameRepairedAnswer(v2, v3, missing);
  const count = commitCount(v3.f);
  await drainCheckpoint(v3.f);
  v3.restart();
  expect(await v3.run(badUrl)).toEqual(badFirst);
  expect(await v3.run(missing)).toEqual(missingFirst);
  expect(commitCount(v3.f)).toBe(count);
});

test("recovery refuses re-signed forged link frames with invalid fields or writes", async () => {
  const overlong = `https://example.com/${"a".repeat(2000)}`;
  const cases: [string, (frame: Json) => void][] = [
    [
      "bad relation",
      (frame) => {
        (frame.events as Json[])[0]!.relation = "BAD";
      },
    ],
    [
      "bad url",
      (frame) => {
        (frame.events as Json[])[0]!.url = "ftp://example.com";
      },
    ],
    [
      "overlong url",
      (frame) => {
        (frame.events as Json[])[0]!.url = overlong;
      },
    ],
    [
      "bad actor",
      (frame) => {
        (frame.events as Json[])[0]!.actor = { kind: "agent", id: "" };
      },
    ],
    [
      "nonexistent issue",
      (frame) => {
        (frame.events as Json[])[0]!.key = "link:work-99:1";
        ((frame.outcome as Json).result as Json).key = "link:work-99:1";
      },
    ],
    [
      "non-empty changes",
      (frame) => {
        frame.changes = [
          { key: "r1", value: { revision: 1, value: { id: "work-1" } } },
        ];
      },
    ],
  ];
  for (const [, edit] of cases) {
    const backend = await linked();
    using _db = backend.f.db;
    rewriteFrame(backend.f, 3, edit);
    await unavailableAfterRestart(backend);
  }
});

test("issue.links matches v2 for a missing issue, an issue without links and a malformed id", async () => {
  const { v2, v3 } = await pair();
  using _v2 = v2.f.db;
  using _v3 = v3.f.db;
  for (const backend of [v2, v3])
    expect((await backend.run(create())).status).toBe(200);
  const empty = await sameAnswer(v2, v3, links("forge-1", "links-empty"));
  expect(resultOf(empty)).toEqual({ records: [] });
  const missing = await sameAnswer(v2, v3, links("forge-99", "links-missing"));
  expect([missing.status, errorOf(missing)?.code]).toEqual([404, "NOT_FOUND"]);
  const malformed = await sameAnswer(v2, v3, links("bad", "links-malformed"));
  expect([malformed.status, errorOf(malformed)?.code]).toEqual([
    400,
    "INPUT_INVALID",
  ]);
});

test("a Unicode link URL within the v2 code-point budget is written and read back identically", async () => {
  const { v2, v3 } = await pair();
  using _v2 = v2.f.db;
  using _v3 = v3.f.db;
  await createAndClaimBoth({ v2, v3 });
  const url = `https://x/${"😀".repeat(1000)}`;
  expect([...url].length).toBe(1010);
  expect(url.length).toBe(2010);
  const written = await sameAnswer(
    v2,
    v3,
    link("unicode-url", { id: "forge-1", relation: "delivers", url }),
  );
  expect(written.status).toBe(200);
  const read = await sameAnswer(v2, v3, links("forge-1", "links-unicode"));
  const records = resultOf(read).records as { value: { url: string } }[];
  expect(records.map((record) => record.value.url)).toEqual([url]);
});
