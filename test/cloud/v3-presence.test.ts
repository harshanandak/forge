import { timingSafeEqual } from "node:crypto";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { writableStore } from "../../cloud/src/store.ts";
import {
  createPresence,
  PRESENCE_MAX_ENTRIES,
  PRESENCE_TTL_MS,
} from "../../cloud/src/v3-presence.ts";
import { issueV3Token } from "../../cloud/src/v3-tokens.ts";
import {
  guardFixture,
  noWrites,
  portableOf,
  portableUpload,
  probe,
} from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 30_000;
const start = Date.parse("2026-12-08T00:00:00.000Z");
const HOUR = 3_600_000;
const env = {
  FORGE_CLOUD_PROJECT: "a",
  FORGE_CLOUD_ID_PREFIX: "forge",
  DIRECTORY: {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: () =>
        Promise.resolve(Response.json({ ok: true, value: { active: true } })),
    }),
  },
};
const iso = (ms: number) => new Date(ms).toISOString();
const createIssue = {
  op: "issue.create",
  requestId: "create",
  input: { title: "Before" },
  context: { actor: { kind: "agent", id: "fixture" } },
};

beforeEach(() => setSystemTime(start));
afterEach(() => setSystemTime());

type Fixture = ReturnType<typeof guardFixture>;
type Token = { id: string; token: string };
type PresenceRow = { device: string; session: string; lastSeen: string };

const bearer = (token: Token) => ({
  authorization: `Bearer ${token.token}`,
});
const keys = (rows: readonly { device: string; session: string }[]) =>
  rows.map(({ device, session }) => `${device}/${session}`);

async function provision(f: Fixture) {
  expect((await f.send(probe, {})).status).toBe(200);
}

async function open() {
  const f = guardFixture(env);
  await provision(f);
  return f;
}

async function issue(
  f: Fixture,
  device = "laptop",
  session = "run-1",
): Promise<Token> {
  const reply = await f.send("devices", { device, session, ttlMs: HOUR });
  expect(reply.status).toBe(200);
  return (reply.body as { value: Token }).value;
}

const heartbeat = (f: Fixture, token: Token) =>
  f.send("holder?subject=x", undefined, bearer(token));

async function presence(f: Fixture): Promise<PresenceRow[]> {
  const effects = f.observeEffects();
  const reply = await f.send(`${probe}/presence`);
  expect(reply.status).toBe(200);
  expect(effects()).toEqual(noWrites);
  return (reply.body as { value: PresenceRow[] }).value;
}

test(
  "an authenticated v3 command records presence and a read heartbeat writes no rows",
  async () => {
    const f = await open();
    using _db = f.db;
    const token = await issue(f);
    expect((await f.send("command", createIssue, bearer(token))).status).toBe(
      200,
    );
    expect(await presence(f)).toEqual([
      { device: "laptop", session: "run-1", lastSeen: iso(start) },
    ]);
    expect((await heartbeat(f, token)).status).toBe(200);
    const effects = f.observeEffects();
    setSystemTime(start + 1000);
    expect((await heartbeat(f, token)).status).toBe(200);
    expect(effects()).toEqual(noWrites);
    expect(await presence(f)).toEqual([
      { device: "laptop", session: "run-1", lastSeen: iso(start + 1000) },
    ]);
  },
  timeout,
);

test(
  "restart starts with empty presence",
  async () => {
    const f = await open();
    using _db = f.db;
    const token = await issue(f);
    expect((await heartbeat(f, token)).status).toBe(200);
    expect(await presence(f)).toHaveLength(1);
    f.restart();
    expect(await presence(f)).toEqual([]);
  },
  timeout,
);

test(
  "revoking a token removes only its device session while other sessions and devices remain",
  async () => {
    const f = await open();
    using _db = f.db;
    const first = await issue(f);
    const second = await issue(f, "laptop", "run-2");
    const tablet = await issue(f, "tablet", "run-1");
    for (const token of [first, second, tablet])
      expect((await heartbeat(f, token)).status).toBe(200);
    expect(await presence(f)).toEqual([
      { device: "laptop", session: "run-1", lastSeen: iso(start) },
      { device: "laptop", session: "run-2", lastSeen: iso(start) },
      { device: "tablet", session: "run-1", lastSeen: iso(start) },
    ]);
    expect((await f.send("revoke", { id: first.id })).status).toBe(200);
    expect(await presence(f)).toEqual([
      { device: "laptop", session: "run-2", lastSeen: iso(start) },
      { device: "tablet", session: "run-1", lastSeen: iso(start) },
    ]);
  },
  timeout,
);

test(
  "revoking a token keeps its session present while a live sibling token covers it",
  async () => {
    const f = await open();
    using _db = f.db;
    const first = await issue(f);
    await issue(f);
    expect((await heartbeat(f, first)).status).toBe(200);
    expect((await f.send("revoke", { id: first.id })).status).toBe(200);
    expect(keys(await presence(f))).toEqual(["laptop/run-1"]);
  },
  timeout,
);

test(
  "revoking by approver removes the sessions that approver's tokens covered",
  async () => {
    const f = await open();
    using _db = f.db;
    const approver = "a".repeat(64);
    const approved = await issueV3Token(
      writableStore(f.storage),
      f.seal(),
      {
        device: "laptop",
        session: "run-1",
        agent: null,
        harness: null,
        ttlMs: HOUR,
      },
      start,
      approver,
    );
    const tablet = await issue(f, "tablet", "run-1");
    expect((await heartbeat(f, approved as Token)).status).toBe(200);
    expect((await heartbeat(f, tablet)).status).toBe(200);
    const reply = await f.send("revoke", { approver });
    expect(reply.status).toBe(200);
    expect(keys(await presence(f))).toEqual(["tablet/run-1"]);
  },
  timeout,
);

test(
  "restore clears presence",
  async () => {
    const source = await open();
    const target = guardFixture(env);
    using _source = source.db;
    using _target = target.db;
    expect((await source.send(`${probe}/checkpoint`, {})).status).toBe(200);
    const data = portableOf(source);
    const uploadAll = async () => {
      const upload = portableUpload(target, data);
      for (const page of data.pages.keys())
        expect((await upload(page)).status).toBe(200);
    };
    await uploadAll();
    const token = await issue(target);
    expect((await heartbeat(target, token)).status).toBe(200);
    expect(await presence(target)).toHaveLength(1);
    await uploadAll();
    expect(await presence(target)).toEqual([]);
  },
  timeout,
);

test(
  "unit list orders live entries by device then session",
  () => {
    const presence = createPresence({ ttlMs: 1000, maxEntries: 10 });
    presence.touch("z-device", "a-session", 3);
    presence.touch("a-device", "z-session", 2);
    presence.touch("a-device", "a-session", 1);
    expect(keys(presence.list(4))).toEqual([
      "a-device/a-session",
      "a-device/z-session",
      "z-device/a-session",
    ]);
  },
  timeout,
);

test(
  "unit an entry exactly ttlMs old is not expired and list drops entries past ttlMs",
  () => {
    const presence = createPresence({ ttlMs: 100, maxEntries: 10 });
    presence.touch("device", "session", 0);
    expect(presence.list(100)).toEqual([
      { device: "device", session: "session", lastSeen: iso(0) },
    ]);
    expect(presence.list(101)).toEqual([]);
  },
  timeout,
);

test(
  "unit sweep removes entries past ttlMs and returns the count removed",
  () => {
    const presence = createPresence({ ttlMs: 100, maxEntries: 10 });
    presence.touch("old", "session", 0);
    presence.touch("new", "session", 20);
    expect(presence.sweep(101)).toBe(1);
    expect(keys(presence.list(101))).toEqual(["new/session"]);
    expect(presence.sweep(101)).toBe(0);
  },
  timeout,
);

test(
  "unit drop removes only that device session and clear removes everything",
  () => {
    const presence = createPresence({ ttlMs: 1000, maxEntries: 10 });
    presence.touch("a-device", "one", 0);
    presence.touch("a-device", "two", 1);
    presence.touch("b-device", "one", 2);
    presence.drop("a-device", "one");
    expect(keys(presence.list(3))).toEqual(["a-device/two", "b-device/one"]);
    presence.clear();
    expect(presence.list(3)).toEqual([]);
  },
  timeout,
);

test(
  "unit at maxEntries touching a new key evicts the oldest lastSeen first",
  () => {
    const presence = createPresence({ ttlMs: 1000, maxEntries: 2 });
    presence.touch("old", "session", 0);
    presence.touch("new", "session", 10);
    presence.touch("new", "session", 20);
    expect(keys(presence.list(30))).toEqual(["new/session", "old/session"]);
    presence.touch("added", "session", 30);
    expect(keys(presence.list(30))).toEqual(["added/session", "new/session"]);
    expect(
      presence.list(30).find(({ device }) => device === "new")?.lastSeen,
    ).toBe(iso(20));
  },
  timeout,
);

test(
  "unit production constants pin the presence bounds",
  () => {
    expect(PRESENCE_TTL_MS).toBe(120_000);
    expect(PRESENCE_MAX_ENTRIES).toBe(1024);
  },
  timeout,
);
