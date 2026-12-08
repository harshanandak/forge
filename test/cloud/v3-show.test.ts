import { timingSafeEqual } from "node:crypto";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { MAX_SHOW_RESPONSE_BYTES } from "../../cloud/src/issue-read.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { canonicalJson } from "../../src/core/config/pointer.ts";
import { signToken } from "../../cloud/src/v3-seal.ts";
import { readV3Value } from "../../cloud/src/v3-store.ts";
import contextSchema from "../../schemas/context.json" with { type: "json" };
import {
  guardFixture,
  newKey,
  noWrites,
  probe,
  recovered,
} from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 30_000;
const time = Date.parse("2026-11-20T12:00:00.000Z");
const ttlMs = 3_600_000;
const leaseMs = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const env = {
  FORGE_CLOUD_PROJECT: "a",
  FORGE_CLOUD_ID_PREFIX: "forge",
  ADMIN_TOKEN: newKey(),
};
const actor = { kind: "agent", id: "fixture" };
const session = { id: "fixture" };
const sessionLimits = contextSchema.$defs.Session.properties;
const overLongDevice = "d".repeat(sessionLimits.device.maxLength + 1);

const create = {
  op: "issue.create",
  requestId: "create",
  input: { title: "Before", body: "Details", labels: ["cloud", "sync"] },
  context: { actor },
};
const claim = {
  op: "issue.claim",
  requestId: "claim",
  input: { id: "forge-1", ttlSeconds: leaseMs / 1000 },
  context: { actor, session },
};
const update = {
  op: "issue.update",
  requestId: "update",
  input: {
    id: "forge-1",
    expectRevision: 1,
    title: "After",
    labels: ["cloud"],
  },
  context: { actor, session, leaseGeneration: 1 },
};
const show = (id = "forge-1", requestId = "show") => ({
  op: "issue.show",
  requestId,
  input: { id },
  context: { actor },
});
const shownAfterHistory = {
  id: "forge-1",
  title: "After",
  body: "Details",
  status: "open",
  labels: ["cloud"],
  dependsOn: [],
  createdAt: iso(time),
  updatedAt: iso(time + 1000),
  revision: 2,
  lease: {
    subject: "issue:work-1",
    holder: { actor, session: { id: "fixture", device: "laptop" } },
    generation: 1,
    expiresAt: iso(time + leaseMs),
  },
};

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Fixture = ReturnType<typeof guardFixture>;
type Json = Record<string, unknown>;
type Answer = { status: number; body: unknown };
type Token = { id: string; token: string };
type Backend = Awaited<ReturnType<typeof open>>;
type StoredToken = {
  id: string;
  hash: string;
  session: string;
  agent: string | null;
  harness: string | null;
  expires_at: number;
  revoked_at: number | null;
  approver: string | null;
};

const codeOf = (a: Answer) =>
  (a.body as { error?: { code: string } }).error?.code;
const resultOf = (a: Answer) => (a.body as { result: Json }).result;
const bearer = (t: Token) => ({ authorization: `Bearer ${t.token}` });

async function issue(f: Fixture, ttl = ttlMs): Promise<Token> {
  const reply = await f.send("devices", {
    device: "laptop",
    session: "fixture",
    ttlMs: ttl,
  });
  expect(reply.status).toBe(200);
  return (reply.body as { value: Token }).value;
}

async function open(kind: "v2" | "v3") {
  const f = guardFixture({ ...env });
  if (kind === "v2") f.restart(false);
  else expect((await f.send(probe, {})).status).toBe(200);
  const token = await issue(f);
  const run = (body: object, t: Token = token): Promise<Answer> =>
    f.send("command", body, bearer(t));
  const restart = () => f.restart(kind === "v3");
  const reprefix = (prefix: string) => {
    (f.env as Json).FORGE_CLOUD_ID_PREFIX = prefix;
    restart();
  };
  return { kind, f, token, run, restart, reprefix };
}

async function play(b: Backend) {
  setSystemTime(time);
  expect((await b.run(create)).status).toBe(200);
  expect((await b.run(claim)).status).toBe(200);
  setSystemTime(time + 1000);
  expect((await b.run(update)).status).toBe(200);
  setSystemTime(time + 2000);
}

async function both() {
  const [v2, v3] = [await open("v2"), await open("v3")];
  await play(v2);
  await play(v3);
  return { v2, v3 };
}

function overlongDevice(b: Backend) {
  b.f.db.run(
    `UPDATE ${b.kind === "v2" ? "domain_cloud_tokens" : "cloud_v3_tokens"} SET device=? WHERE id=?`,
    [overLongDevice, b.token.id],
  );
  if (b.kind === "v2") return;
  const row = b.f.db
    .query<StoredToken, [string]>("SELECT * FROM cloud_v3_tokens WHERE id=?")
    .get(b.token.id)!;
  const mac = signToken(b.f.seal(), {
    id: row.id,
    hash: row.hash,
    device: overLongDevice,
    session: row.session,
    agent: row.agent,
    harness: row.harness,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    approver: row.approver,
  });
  b.f.db.run("UPDATE cloud_v3_tokens SET mac=? WHERE id=?", [mac, b.token.id]);
}

const commitCount = ({ db }: Fixture) =>
  db
    .query<{ n: number }, []>("SELECT count(*) AS n FROM cloud_v3_commits")
    .get()!.n;

function statements(f: Fixture) {
  const seen: string[] = [];
  const inner = f.storage.sql.exec.bind(f.storage.sql);
  f.storage.sql.exec = (statement, ...bindings) => {
    seen.push(statement);
    return inner(statement, ...bindings);
  };
  return seen;
}

const imageReads = (seen: string[]) =>
  seen.filter((sql) => /cloud_v3_(pages|commits)/.test(sql));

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

const enc = (text: string) => new TextEncoder().encode(text);
const slow = (text: string, between: () => unknown) =>
  new ReadableStream<Uint8Array>({
    start: (c) => c.enqueue(enc(text.slice(0, 9))),
    async pull(c) {
      await between();
      c.enqueue(enc(text.slice(9)));
      c.close();
    },
  });

test(
  "show through the ordinary command route returns the v2 wrapper for the same history",
  async () => {
    const { v2, v3 } = await both();
    using _a = v2.f.db;
    using _b = v3.f.db;
    const expected = await v2.run(show());
    const actual = await v3.run(show());
    expect(expected.status).toBe(200);
    expect(actual).toEqual(expected);
    expect(resultOf(actual)).toMatchObject(shownAfterHistory);
    const db = writableStore(v3.f.storage);
    const granted = readV3Value(
      db,
      recovered(db, v3.f.seal()),
      "lease",
      "issue:work-1",
    );
    expect((resultOf(actual).lease as Json).expiresAt).toBe(granted?.expiresAt);
    expect(actual.body).toMatchObject({ ok: true, op: "issue.show" });
    for (const hidden of ["prefix", "closeReason", "digest"])
      expect(Object.hasOwn(resultOf(actual), hidden)).toBe(false);
  },
  timeout,
);

test(
  "show from a caller presenting a lease context with an over-long device label matches v2 while its write is refused",
  async () => {
    const { v2, v3 } = await both();
    using _a = v2.f.db;
    using _b = v3.f.db;
    for (const b of [v2, v3]) overlongDevice(b);
    const leasedRead = {
      ...show(),
      context: { actor, session, leaseGeneration: 1 },
    };
    const expected = await v2.run(leasedRead);
    const actual = await v3.run(leasedRead);
    expect(expected.status).toBe(200);
    expect(actual).toEqual(expected);
    const write = {
      ...update,
      requestId: "update-over-long-device",
      input: { id: "forge-1", expectRevision: 2, title: "Over-long" },
    };
    const refused = await v3.run(write);
    expect([refused.status, codeOf(refused)]).toEqual([403, "AUTH_FORBIDDEN"]);
    expect(
      (refused.body as { error?: { message?: string } }).error?.message,
    ).toBe(
      "This caller cannot hold a lease: its device or owner label is empty or too long",
    );
  },
  timeout,
);

test(
  "show follows a later update after an earlier show, with the new revision and time",
  async () => {
    const { v2, v3 } = await both();
    using _a = v2.f.db;
    using _b = v3.f.db;
    expect(await v3.run(show())).toEqual(await v2.run(show()));
    setSystemTime(time + 3000);
    const again = {
      ...update,
      requestId: "update-again",
      input: { id: "forge-1", expectRevision: 2, title: "Again" },
    };
    for (const b of [v2, v3]) expect((await b.run(again)).status).toBe(200);
    const actual = await v3.run(show());
    expect(actual).toEqual(await v2.run(show()));
    expect(resultOf(actual)).toMatchObject({
      title: "Again",
      revision: 3,
      updatedAt: iso(time + 3000),
    });
    v3.restart();
    expect(await v3.run(show())).toEqual(actual);
  },
  timeout,
);

test(
  "show answers a fresh issue with the creation time and no lease, as v2 does",
  async () => {
    const [v2, v3] = [await open("v2"), await open("v3")];
    using _a = v2.f.db;
    using _b = v3.f.db;
    for (const b of [v2, v3]) expect((await b.run(create)).status).toBe(200);
    const expected = await v2.run(show());
    const actual = await v3.run(show());
    expect(actual).toEqual(expected);
    expect(resultOf(actual)).toEqual({
      id: "forge-1",
      title: "Before",
      body: "Details",
      status: "open",
      labels: ["cloud", "sync"],
      dependsOn: [],
      createdAt: iso(time),
      updatedAt: iso(time),
      revision: 1,
    });
  },
  timeout,
);

test(
  "show fails closed without writes when a revision-two record has no revision-two update outcome",
  async () => {
    const b = await open("v3");
    using _db = b.f.db;
    expect((await b.run(create)).status).toBe(200);
    const value = {
      id: "work-1",
      prefix: "forge",
      title: "Without outcome",
      body: "Details",
      status: "open",
      labels: ["cloud", "sync"],
      dependsOn: [],
      createdAt: iso(time),
    };
    const put = await b.f.send(`${probe}/commits`, {
      frames: [
        {
          operation: "fixture.put",
          time: time + 1000,
          events: [{ key: "r1", revision: 2, value }],
          changes: [{ key: "r1", value: { revision: 2, value } }],
        },
      ],
    });
    expect(put.status).toBe(200);
    b.restart();
    const effects = b.f.observeEffects();
    const reply = await b.run(show());
    expect([reply.status, codeOf(reply)]).toEqual([503, "UNAVAILABLE"]);
    expect(effects()).toEqual(noWrites);
  },
  timeout,
);

test(
  "a lease shows only while it is live, and an expired one is left out as in v2",
  async () => {
    const { v2, v3 } = await both();
    using _a = v2.f.db;
    using _b = v3.f.db;
    setSystemTime(time + leaseMs - 1);
    const live = await v3.run(show());
    expect(live).toEqual(await v2.run(show()));
    expect(resultOf(live).lease).toBeDefined();
    setSystemTime(time + leaseMs);
    const expired = await v3.run(show());
    expect(expired).toEqual(await v2.run(show()));
    expect(expired.status).toBe(200);
    expect(Object.hasOwn(resultOf(expired), "lease")).toBe(false);
  },
  timeout,
);

test(
  "a refused issue.update leaves the updatedAt shown by issue.show unchanged",
  async () => {
    const { v2, v3 } = await both();
    using _a = v2.f.db;
    using _b = v3.f.db;
    const before = await v3.run(show());
    expect(before).toEqual(await v2.run(show()));
    expect(resultOf(before)).toMatchObject({
      revision: 2,
      updatedAt: iso(time + 1000),
    });
    const stale = {
      ...update,
      requestId: "stale-update",
      input: { id: "forge-1", expectRevision: 1, title: "Stale" },
    };
    for (const b of [v2, v3]) {
      const refused = await b.run(stale);
      expect([refused.status, codeOf(refused)]).toEqual([
        409,
        "REVISION_CONFLICT",
      ]);
    }
    expect(await v3.run(show())).toEqual(before);
    expect(await v3.run(show())).toEqual(await v2.run(show()));
  },
  timeout,
);

test(
  "show refuses what v2 refuses with the same status and error",
  async () => {
    const { v2, v3 } = await both();
    using _a = v2.f.db;
    using _b = v3.f.db;
    const cases: [string, object][] = [
      ["an unknown id", show("forge-9")],
      ["an unknown prefix", show("zz-1")],
      ["a malformed id", show("forge-x")],
      ["a leading zero id", show("forge-01")],
      ["a missing id", { ...show(), input: {} }],
      ["an extra input field", { ...show(), input: { id: "forge-1", x: 1 } }],
      ["a missing context", { ...show(), context: {} }],
    ];
    for (const [name, body] of cases) {
      const expected = await v2.run(body);
      const actual = await v3.run(body);
      expect([name, actual]).toEqual([name, expected]);
    }
    const missing = await v3.run(show("forge-9"));
    expect([missing.status, codeOf(missing)]).toEqual([404, "NOT_FOUND"]);
  },
  timeout,
);

test(
  "a historical id prefix resolves as in v2 and the shown ids carry the current prefix",
  async () => {
    const { v2, v3 } = await both();
    using _a = v2.f.db;
    using _b = v3.f.db;
    for (const b of [v2, v3]) b.reprefix("next");
    for (const id of ["forge-1", "next-1", "work-1", "zz-1", "forge-2"]) {
      const expected = await v2.run(show(id));
      const actual = await v3.run(show(id));
      expect([id, actual]).toEqual([id, expected]);
    }
    const historical = await v3.run(show("forge-1"));
    expect(resultOf(historical)).toMatchObject({ id: "next-1", revision: 2 });
    const unknown = await v3.run(show("zz-1"));
    expect([unknown.status, codeOf(unknown)]).toEqual([400, "INPUT_INVALID"]);
  },
  timeout,
);

test(
  "show returns the update's time after an expired update outcome is replaced by a later refusal",
  async () => {
    const f = guardFixture({ ...env });
    using _db = f.db;
    expect((await f.send(probe, {})).status).toBe(200);
    const firstExpiry = time + leaseMs;
    const retryExpiry = firstExpiry + 1000;
    const owner = (expiresAt: number) => ({
      "X-Forge-Owner": "laptop",
      "X-Forge-Owner-Expires": String(expiresAt),
    });
    const run = (body: object, expiresAt: number) =>
      f.send(`${probe}/command`, body, owner(expiresAt));
    const outcomeCount = () =>
      recovered(writableStore(f.storage), f.seal()).entries.outcome.size;
    expect((await run(create, firstExpiry)).status).toBe(200);
    expect((await run(claim, firstExpiry)).status).toBe(200);
    setSystemTime(time + 1000);
    expect((await run(update, firstExpiry)).status).toBe(200);
    const before = await run(show(), firstExpiry);
    expect(resultOf(before)).toMatchObject({
      revision: 2,
      updatedAt: iso(time + 1000),
    });
    const outcomes = outcomeCount();
    setSystemTime(firstExpiry);
    const replaced = await run(update, retryExpiry);
    expect([replaced.status, codeOf(replaced)]).toEqual([409, "LEASE_EXPIRED"]);
    expect(outcomeCount()).toBe(outcomes);
    const reply = await run(show(), retryExpiry);
    expect(reply.status).toBe(200);
    expect(resultOf(reply)).toMatchObject({
      revision: 2,
      updatedAt: iso(time + 1000),
    });
  },
  timeout,
);

test(
  "show uses the outcome fallback for an old-shape revision-two slot",
  async () => {
    const b = await open("v3");
    using _db = b.f.db;
    await play(b);
    rewriteFrame(b.f, 3, (frame) => {
      const slot = (frame.changes as Json[])[0]!.value as Json;
      expect(slot.updatedAt).toBe(iso(time + 1000));
      delete slot.updatedAt;
    });
    b.restart();
    const reply = await b.run(show());
    expect(reply.status).toBe(200);
    expect(resultOf(reply)).toMatchObject({
      revision: 2,
      updatedAt: iso(time + 1000),
    });
  },
  timeout,
);

test(
  "recovery refuses a forged record updatedAt that differs from its frame time",
  async () => {
    const b = await open("v3");
    using _db = b.f.db;
    await play(b);
    rewriteFrame(b.f, 3, (frame) => {
      const slot = (frame.changes as Json[])[0]!.value as Json;
      expect(slot.updatedAt).toBe(iso(time + 1000));
      slot.updatedAt = iso(time + 1001);
    });
    b.restart();
    const reply = await b.f.send(probe, {});
    expect([reply.status, codeOf(reply)]).toEqual([503, "UNAVAILABLE"]);
  },
  timeout,
);

test(
  "show writes no rows and opens no v2 table on a v3 root",
  async () => {
    const b = await open("v3");
    using _db = b.f.db;
    await play(b);
    const frames = commitCount(b.f);
    const effects = b.f.observeEffects();
    for (const id of ["forge-1", "forge-9", "zz-1", "forge-x"])
      await b.run(show(id));
    expect((await b.run(show())).status).toBe(200);
    expect(effects()).toEqual(noWrites);
    expect(commitCount(b.f)).toBe(frames);
    expect(
      b.f.db
        .query(
          "SELECT name FROM sqlite_schema WHERE (name GLOB 'state_*' OR name GLOB 'domain_cloud_*') AND name NOT IN ('domain_cloud_login', 'domain_cloud_browser_attempts')",
        )
        .all(),
    ).toEqual([]);
  },
  timeout,
);

test(
  "show gives the same answer warm, after an object restart and after a checkpoint, with no writes",
  async () => {
    const b = await open("v3");
    using _db = b.f.db;
    await play(b);
    const warm = await b.run(show());
    expect(resultOf(warm)).toMatchObject(shownAfterHistory);
    b.restart();
    const effects = b.f.observeEffects();
    expect(await b.run(show())).toEqual(warm);
    expect(effects()).toEqual(noWrites);
    for (let more = true; more;) {
      const reply = await b.f.send(`${probe}/checkpoint`, {});
      expect(reply.status).toBe(200);
      more = (reply.body as { value: { more: boolean } }).value.more;
    }
    b.restart();
    const cold = b.f.observeEffects();
    expect(await b.run(show())).toEqual(warm);
    expect(cold()).toEqual(noWrites);
  },
  timeout,
);

test(
  "a revoked or expired token is refused before any image read",
  async () => {
    const b = await open("v3");
    using _db = b.f.db;
    await play(b);
    const short = await issue(b.f, 1000);
    const fresh = await issue(b.f);
    expect((await b.f.send("revoke", { id: b.token.id })).status).toBe(200);
    setSystemTime(time + 3000);
    b.restart();
    const seen = statements(b.f);
    const effects = b.f.observeEffects();
    const revoked = await b.run(show(), b.token);
    expect([revoked.status, codeOf(revoked)]).toEqual([401, "AUTH_REVOKED"]);
    const expired = await b.run(show(), short);
    expect([expired.status, codeOf(expired)]).toEqual([401, "AUTH_EXPIRED"]);
    expect(imageReads(seen)).toEqual([]);
    expect(effects()).toEqual(noWrites);
    expect((await b.run(show(), fresh)).status).toBe(200);
    expect(imageReads(seen).length).toBeGreaterThan(0);
  },
  timeout,
);

test(
  "a token revoked while the show body is read ends the read",
  async () => {
    const b = await open("v3");
    using _db = b.f.db;
    await play(b);
    const other = await issue(b.f);
    const response = await b.f.fetch(
      new Request("https://fixture.example/p/a/command", {
        method: "POST",
        headers: bearer(other),
        body: slow(JSON.stringify(show()), () =>
          b.f.send("revoke", { id: other.id }),
        ),
        duplex: "half",
      }),
    );
    expect(response.status).toBe(401);
    expect(
      ((await response.json()) as { error: { code: string } }).error.code,
    ).toBe("AUTH_REVOKED");
  },
  timeout,
);

test(
  "show of the largest issue a v3 write admits stays within the response bound",
  async () => {
    const b = await open("v3");
    using _db = b.f.db;
    const big = {
      ...create,
      input: {
        title: "T".repeat(500),
        body: "b".repeat(65_536),
        labels: Array.from({ length: 64 }, (_, i) => `${"l".repeat(90)}${i}`),
      },
    };
    expect((await b.run(big)).status).toBe(200);
    b.restart();
    const reply = await b.f.sendText("command", show(), bearer(b.token));
    expect(reply.status).toBe(200);
    expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(
      MAX_SHOW_RESPONSE_BYTES,
    );
    expect(JSON.parse(reply.text)).toMatchObject({
      ok: true,
      result: { id: "forge-1", revision: 1 },
    });
  },
  timeout,
);
