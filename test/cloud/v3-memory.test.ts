import { timingSafeEqual } from "node:crypto";
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import { canonicalJson } from "../../src/core/config/pointer.ts";
import { guardFixture, newKey, probe } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

setDefaultTimeout(30_000);

const time = Date.parse("2026-11-20T12:00:00.000Z");
const env = {
  FORGE_CLOUD_PROJECT: "a",
  FORGE_CLOUD_ID_PREFIX: "forge",
  ADMIN_TOKEN: newKey(),
};
const actor = { kind: "agent", id: "fixture" } as const;

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Json = Record<string, unknown>;

async function open(overrides: Record<string, string> = {}) {
  const f = guardFixture({ ...env, ...overrides });
  expect((await f.send(probe, {})).status).toBe(200);
  const issued = await f.send("devices", {
    device: "laptop",
    session: "fixture",
    ttlMs: 3_600_000,
  });
  expect(issued.status).toBe(200);
  const token = (issued.body as { value: { token: string } }).value.token;
  const headers = { authorization: `Bearer ${token}` };
  const run = async (body: object) => {
    const reply = await f.sendText("command", body, headers);
    return {
      status: reply.status,
      body: JSON.parse(reply.text) as Json,
    };
  };
  return { f, run };
}

const addNote = (requestId: string, input: object) => ({
  op: "memory.add",
  requestId,
  input,
  context: { actor },
});
const search = (requestId: string, input: object) => ({
  op: "memory.search",
  requestId,
  input,
  context: { actor },
});
const showNote = (requestId: string, id: string) => ({
  op: "memory.show",
  requestId,
  input: { id },
  context: { actor },
});
const propose = (requestId: string, input: object) => ({
  op: "decision.propose",
  requestId,
  input,
  context: { actor },
});
const listDecisions = (requestId: string, input: object = {}) => ({
  op: "decision.list",
  requestId,
  input,
  context: { actor },
});

const result = (
  reply: Awaited<ReturnType<typeof open>>["run"] extends (
    body: never,
  ) => Promise<infer R>
    ? R
    : never,
) => reply.body.result as Json;

test("memory.add, memory.search and memory.show round-trip a note", async () => {
  const { f, run } = await open();
  using _db = f.db;
  const added = await run(
    addNote("add-1", {
      text: "Use Bun workspaces for the monorepo",
      scope: "forge",
      tags: ["decision"],
    }),
  );
  expect(added.status).toBe(200);
  expect(result(added)).toMatchObject({
    id: "note-1",
    revision: 1,
    text: "Use Bun workspaces for the monorepo",
    scope: "forge",
    tags: ["decision"],
  });
  const found = await run(search("search-1", { query: "workspaces" }));
  expect(found.status).toBe(200);
  const hits = (result(found).hits ?? []) as Json[];
  expect(hits).toHaveLength(1);
  expect(hits[0]).toMatchObject({ id: "note-1" });
  expect(typeof hits[0]?.score).toBe("number");
  const shown = await run(showNote("show-1", "note-1"));
  expect(shown.status).toBe(200);
  expect(result(shown)).toMatchObject({
    id: "note-1",
    text: "Use Bun workspaces for the monorepo",
  });
  const missing = await run(showNote("show-2", "note-99"));
  expect(missing.status).toBe(404);
  expect((missing.body.error as Json).code).toBe("NOT_FOUND");
}, 30_000);

test("qualified note ids map to the project note and links normalize", async () => {
  const { f, run } = await open();
  using _db = f.db;
  const added = await run(
    addNote("add-qualified", {
      text: "Linked note",
      links: ["device/note-1", "note-1", "project/0123456789abcdef/note-2"],
    }),
  );
  expect(added.status).toBe(200);
  expect(result(added).links).toEqual(["note-1", "note-2"]);
  for (const [index, id] of [
    "note-1",
    "device/note-1",
    "project/0123456789abcdef/note-1",
  ].entries()) {
    const shown = await run(showNote(`show-qualified-${index}`, id));
    expect(shown.status).toBe(200);
    expect(result(shown)).toMatchObject({
      id: "note-1",
      links: ["note-1", "note-2"],
    });
  }
}, 30_000);

test("memory.add accepts a null scope as unscoped", async () => {
  const { f, run } = await open();
  using _db = f.db;
  const added = await run(
    addNote("add-null-scope", { text: "Unscoped note", scope: null }),
  );
  expect(added.status).toBe(200);
  expect(result(added)).toMatchObject({ id: "note-1" });
  expect(result(added).scope).toBeUndefined();
}, 30_000);

test("a brainstorm note keeps its date and raw trail", async () => {
  const { f, run } = await open();
  using _db = f.db;
  const added = await run(
    addNote("add-brainstorm", {
      kind: "brainstorm",
      date: "2026-11-20",
      text: "Compressed: ship the registry before the scheduler",
      rawTrail: ["forge-7", "https://example.test/thread/1"],
      tags: ["brainstorm"],
    }),
  );
  expect(added.status).toBe(200);
  expect(result(added)).toMatchObject({
    id: "note-1",
    kind: "brainstorm",
    date: "2026-11-20",
    rawTrail: ["forge-7", "https://example.test/thread/1"],
  });
  const shown = await run(showNote("show-brainstorm", "note-1"));
  expect(result(shown)).toMatchObject({
    kind: "brainstorm",
    date: "2026-11-20",
  });
}, 30_000);

test("decision.propose stores the reasoning chain and decision.list returns it", async () => {
  const { f, run } = await open();
  using _db = f.db;
  const proposed = await run(
    propose("propose-1", {
      title: "Store notes in the v3 memory collection",
      text: "Notes are a typed v3 collection, not outcome slots",
      premises: ["Outcome slots expire with their receipts"],
      assumptions: ["Checkpointing stays generic over collections"],
      evidence: ["forge-42 timed out after receipt expiry"],
      rejectedAlternatives: [
        {
          alternative: "Reuse outcome slots",
          reason: "Notes would vanish when receipts age out",
        },
      ],
      revisitTrigger: "Outcome retention changes to keep results durably",
      rawTrail: ["forge-42"],
    }),
  );
  expect(proposed.status).toBe(200);
  expect(result(proposed)).toMatchObject({
    id: "ADR-001",
    number: 1,
    status: "proposed",
    premises: ["Outcome slots expire with their receipts"],
    rejectedAlternatives: [
      {
        alternative: "Reuse outcome slots",
        reason: "Notes would vanish when receipts age out",
      },
    ],
    revisitTrigger: "Outcome retention changes to keep results durably",
  });
  const listed = await run(listDecisions("list-1"));
  expect(listed.status).toBe(200);
  const decisions = (result(listed).decisions ?? []) as Json[];
  expect(decisions).toHaveLength(1);
  expect(decisions[0]).toMatchObject({
    id: "ADR-001",
    evidence: ["forge-42 timed out after receipt expiry"],
    rawTrail: ["forge-42"],
  });
  const adopted = await run(listDecisions("list-2", { status: "adopted" }));
  expect((result(adopted).decisions ?? []) as Json[]).toHaveLength(0);
}, 30_000);

test("invalid memory and decision inputs are refused", async () => {
  const { f, run } = await open();
  using _db = f.db;
  const badNote = await run(addNote("bad-note", { text: "" }));
  expect(badNote.status).toBe(400);
  expect((badNote.body.error as Json).code).toBe("INPUT_INVALID");
  const badKind = await run(
    addNote("bad-kind", { text: "hello", kind: "diary" }),
  );
  expect(badKind.status).toBe(400);
  const badDecision = await run(propose("bad-decision", { title: "No text" }));
  expect(badDecision.status).toBe(400);
  expect((badDecision.body.error as Json).code).toBe("INPUT_INVALID");
  const searched = await run(search("search-empty", { query: "anything" }));
  expect(result(searched).hits).toEqual([]);
}, 30_000);

test("notes survive a checkpoint and restart", async () => {
  const { f, run } = await open();
  using _db = f.db;
  expect(
    (
      await run(
        addNote("add-checkpoint", { text: "Durable across checkpoints" }),
      )
    ).status,
  ).toBe(200);
  let more = true;
  while (more) {
    const reply = await f.send(`${probe}/checkpoint`, {});
    expect(reply.status).toBe(200);
    more = (reply.body as { value: { more: boolean } }).value.more;
  }
  f.restart(true);
  const found = await run(search("search-checkpoint", { query: "Durable" }));
  expect(found.status).toBe(200);
  expect(((result(found).hits ?? []) as Json[])[0]).toMatchObject({
    id: "note-1",
    text: "Durable across checkpoints",
  });
}, 30_000);

test("a tampered memory frame is refused after restart", async () => {
  const { f, run } = await open();
  using _db = f.db;
  expect(
    (await run(addNote("add-tamper", { text: "Original text" }))).status,
  ).toBe(200);
  const row = f.db
    .query<{ body: string }, []>(
      "SELECT body FROM cloud_v3_commits ORDER BY sequence DESC LIMIT 1",
    )
    .get();
  expect(row).toBeDefined();
  const frame = JSON.parse(row!.body) as Json;
  const events = frame.events as Json[];
  events[0] = { ...events[0], text: "Forged text" };
  const body = canonicalJson(frame);
  const sequence = Number(frame.sequence);
  f.db.run("UPDATE cloud_v3_commits SET body=?, mac=? WHERE sequence=?", [
    body,
    f.sign(sequence, body),
    sequence,
  ]);
  f.restart(true);
  const reply = await f.send(probe);
  expect([
    reply.status,
    (reply.body as { error?: { code?: string } }).error?.code,
  ]).toEqual([503, "UNAVAILABLE"]);
}, 30_000);

test("decision.list pages by response bytes and continues with next", async () => {
  const { f, run } = await open({
    FORGE_CLOUD_V3_CHECKPOINT_BUCKETS_MAX: "512",
  });
  using _db = f.db;
  const big = (title: string) => ({
    title,
    text: "x".repeat(8000),
    consequences: "y".repeat(4000),
    premises: Array.from({ length: 16 }, (_v, i) => `${i}-${"p".repeat(990)}`),
    assumptions: Array.from(
      { length: 16 },
      (_v, i) => `${i}-${"a".repeat(990)}`,
    ),
    evidence: Array.from({ length: 16 }, (_v, i) => `${i}-${"e".repeat(990)}`),
    rejectedAlternatives: Array.from({ length: 8 }, (_v, i) => ({
      alternative: `${i}-${"r".repeat(990)}`,
      reason: `${i}-${"s".repeat(990)}`,
    })),
    rawTrail: Array.from({ length: 32 }, (_v, i) => `${i}-${"t".repeat(95)}`),
  });
  const drain = async () => {
    for (let pass = 0; pass < 2; pass++) {
      let more = true;
      while (more) {
        const reply = await f.send(`${probe}/checkpoint`, {});
        expect(reply.status).toBe(200);
        more = (reply.body as { value: { more: boolean } }).value.more;
      }
    }
  };
  for (let n = 1; n <= 14; n++) {
    let reply = await run(
      propose(`propose-big-${n}`, big(`Big decision ${n}`)),
    );
    for (
      let attempt = 0;
      reply.status !== 200 &&
      (reply.body.error as Json).code === "STORAGE_LIMIT_EXCEEDED" &&
      attempt < 8;
      attempt++
    ) {
      await drain();
      reply = await run(propose(`propose-big-${n}`, big(`Big decision ${n}`)));
    }
    if (reply.status !== 200)
      throw new Error(`propose ${n}: ${JSON.stringify(reply.body)}`);
    await drain();
  }
  const first = await run(listDecisions("list-big-1"));
  expect(first.status).toBe(200);
  const firstResult = result(first);
  const firstPage = firstResult.decisions as Json[];
  expect(firstResult.truncated).toBe(true);
  expect(typeof firstResult.next).toBe("number");
  expect(firstPage.length).toBeGreaterThan(0);
  expect(firstPage.length).toBeLessThan(14);
  const second = await run(
    listDecisions("list-big-2", { after: firstResult.next }),
  );
  expect(second.status).toBe(200);
  const secondResult = result(second);
  const secondPage = secondResult.decisions as Json[];
  expect(secondResult.truncated).toBe(false);
  const numbers = [...firstPage, ...secondPage].map(
    (decision) => decision.number,
  );
  expect(numbers).toEqual(Array.from({ length: 14 }, (_v, i) => i + 1));
}, 30_000);
