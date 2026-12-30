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
import type { SqlDatabase } from "../../src/ports/store.ts";
import { Project } from "../../cloud/src/project.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { exportV3 } from "./v3-export-helper.ts";
import { decisionEffect } from "../../cloud/src/v3-memory.ts";
import { listV3Decisions } from "../../cloud/src/v3-memory-reads.ts";
import type { V3Image } from "../../cloud/src/v3-store.ts";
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
const listNotes = (requestId: string, input: object = {}) => ({
  op: "cloud.memory-list",
  requestId,
  input,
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
  expect(result(await run(listNotes("list-notes"))).notes).toMatchObject([
    { id: "note-1", text: "Use Bun workspaces for the monorepo" },
  ]);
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
    "device/note-0001",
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

for (const scenario of ["legacy", "similar"])
  test(`portable memory survives ${scenario} receipts`, async () => {
    const source = await open();
    using _source = source.f.db;
    const older =
      "Owner 2026-10-24: always use the fast service tier for Sol, Terra and Codex delegates; speed matters more than usage right now.";
    const later =
      "Owner 2026-11-13: use the default service tier for every model and delegate; do not use fast or priority tiers.";
    const first = await source.run(addNote("add-portable", { text: older }));
    expect(first.status).toBe(200);
    const call = addNote("second-portable", { text: later });
    const second = await source.run(call);
    expect(second.status).toBe(200);
    const row = source.f.db
      .query<{ body: string }, []>(
        "SELECT body FROM cloud_v3_commits ORDER BY sequence DESC LIMIT 1",
      )
      .get()!;
    const frame = JSON.parse(row.body) as {
      sequence: number;
      operation: string;
      events: Json[];
      outcome: { result: Json };
    };
    if (scenario === "legacy") {
      const { revision: _revision, ...note } = result(first);
      frame.operation = "memory.propose-forget";
      frame.events = [{ key: "forget:1", id: "note-1", withdraw: false }];
      frame.outcome.result = {
        status: "proposed",
        id: "note-1",
        note: { ...note, proposedForget: true },
      };
      const body = canonicalJson(frame);
      source.f.db.run(
        "UPDATE cloud_v3_commits SET body=?, mac=? WHERE sequence=?",
        [body, source.f.sign(frame.sequence, body), frame.sequence],
      );
    } else {
      expect(result(second).similar).toMatchObject([{ id: "note-1" }]);
      const stored = {
        id: "note-2",
        revision: 1,
        kind: "note",
        text: later,
        tags: [],
        links: [],
        createdAt: new Date(time).toJSON(),
        updatedAt: new Date(time).toJSON(),
      };
      expect(canonicalJson(frame.outcome.result)).toBe(canonicalJson(stored));
      expect(result(await source.run(call))).toEqual(stored);
    }
    source.f.restart(true);
    expect((await source.run(showNote("read-old", "note-1"))).status).toBe(200);
    let more = true;
    while (more) {
      const reply = await source.f.send(`${probe}/checkpoint`, {});
      expect(reply.status).toBe(200);
      more = (reply.body as { value: { more: boolean } }).value.more;
    }
    const exported = exportV3(
      writableStore(source.f.storage),
      source.f.seal(),
      String(source.f.context.id),
      Project.admitLeaseRequest,
      undefined,
      undefined,
      undefined,
      "3f1c2b9e-8d4a-4c6b-9e1f-0a2b3c4d5e6f",
    );
    expect(exported.manifest.format).toBe("forge-portable/6");
    const target = guardFixture(env);
    using _target = target.db;
    for (const [page, member] of exported.pages.entries()) {
      const reply = await target.send(
        "restore",
        {
          page,
          ...member,
          ...(page === 0 ? { manifest: exported.manifest } : {}),
        },
        page === 0 ? { "X-Forge-Manifest-Digest": exported.pin } : {},
      );
      expect(reply.status).toBe(200);
    }
    const shown = await target.send(
      `${probe}/command`,
      showNote("show-restored-note", "note-1"),
      {
        "X-Forge-Owner": "laptop",
        "X-Forge-Owner-Expires": String(time + 3_600_000),
      },
    );
    expect(shown.status).toBe(200);
    expect((shown.body as Json).result).toMatchObject({
      id: "note-1",
      text: older,
      ...(scenario === "legacy" ? { proposedForget: true } : {}),
    });
    expect(
      (await source.run(addNote("after-checkpoint", { text: "New write" })))
        .status,
    ).toBe(200);
    expect(
      (
        await source.run({
          ...call,
          requestId: "new-forget",
          op: "memory.propose-forget",
          input: { id: "note-1" },
        })
      ).status,
    ).not.toBe(200);
  }, 30_000);

test("decision.list pages by response bytes and continues with next", () => {
  const entries = new Map<string, { readonly value: unknown }>();
  for (let n = 1; n <= 14; n++) {
    const effect = decisionEffect({
      title: `Big decision ${n}`,
      text: "x".repeat(8000),
      consequences: "y".repeat(4000),
      premises: Array.from(
        { length: 16 },
        (_v, i) => `${i}-${"p".repeat(990)}`,
      ),
      assumptions: Array.from(
        { length: 16 },
        (_v, i) => `${i}-${"a".repeat(990)}`,
      ),
      evidence: Array.from(
        { length: 16 },
        (_v, i) => `${i}-${"e".repeat(990)}`,
      ),
      rejectedAlternatives: Array.from({ length: 8 }, (_v, i) => ({
        alternative: `${i}-${"r".repeat(990)}`,
        reason: `${i}-${"s".repeat(990)}`,
      })),
      rawTrail: Array.from({ length: 32 }, (_v, i) => `${i}-${"t".repeat(95)}`),
      number: n,
      time,
    });
    const slot = effect.writes[1]!;
    entries.set(slot.key, { value: slot.value });
  }
  const image = {
    entries: { memory: entries },
    values: new Map(),
  } as unknown as V3Image;
  const db = {} as unknown as SqlDatabase;
  const first = listV3Decisions(db, image, {});
  expect(first.truncated).toBe(true);
  expect(typeof first.next).toBe("number");
  expect(first.decisions.length).toBeGreaterThan(0);
  expect(first.decisions.length).toBeLessThan(14);
  const second = listV3Decisions(db, image, { after: first.next });
  expect(second.truncated).toBe(false);
  const numbers = [...first.decisions, ...second.decisions].map(
    (decision) => decision.number,
  );
  expect(numbers).toEqual(Array.from({ length: 14 }, (_v, i) => i + 1));
}, 30_000);

test("old forget receipts replay all outcomes after restart", async () => {
  const { f, run } = await open();
  using _db = f.db;
  const { revision: _revision, ...note } = result(
    await run(addNote("seed", { text: "Seed" })),
  );
  for (const status of [
    "not_found",
    "not_proposed",
    "proposed",
    "already_proposed",
    "withdrawn",
    "INPUT_INVALID",
  ]) {
    const invalid = status === "INPUT_INVALID";
    expect(
      (await run(addNote("receipt-" + status, { text: invalid ? "" : status })))
        .status,
    ).toBe(invalid ? 400 : 200);
    const row = f.db
      .query<{ body: string }, []>(
        "SELECT body FROM cloud_v3_commits ORDER BY sequence DESC LIMIT 1",
      )
      .get()!;
    const frame = JSON.parse(row.body) as {
      sequence: number;
      operation: string;
      events: Json[];
      outcome: { result: Json };
    };
    frame.operation = "memory.propose-forget";
    if (invalid)
      frame.outcome.result.message =
        "input must be { id, withdraw? } with a valid note id";
    else {
      const missing = status === "not_found";
      const id = missing ? "note-2" : "note-1";
      const withdraw = status === "not_proposed" || status === "withdrawn";
      frame.events = [{ key: missing ? "forget:2" : "forget:1", id, withdraw }];
      frame.outcome.result = {
        status,
        id,
        ...(missing
          ? {}
          : {
              note: { ...note, ...(withdraw ? {} : { proposedForget: true }) },
            }),
      };
    }
    const body = canonicalJson(frame);
    f.db.run("UPDATE cloud_v3_commits SET body=?, mac=? WHERE sequence=?", [
      body,
      f.sign(frame.sequence, body),
      frame.sequence,
    ]);
    f.restart(true);
    expect(
      (await run(showNote("show-" + status, "note-1"))).status,
      status,
    ).toBe(200);
  }
});
