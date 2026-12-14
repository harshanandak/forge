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

const time = Date.parse("2026-11-20T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const owner = "oauth-owner:fixture";
const actor = { kind: "agent", id: "fixture" };
const session = { id: "fixture" };
const env = {
  FORGE_CLOUD_PROJECT: "a",
  FORGE_CLOUD_ID_PREFIX: "forge",
  ADMIN_TOKEN: newKey(),
};

type Fixture = ReturnType<typeof guardFixture>;
type Listed = {
  items: { id: string; lease?: unknown }[];
  truncated: boolean;
  next?: string;
};

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

const numberOf = (id: string) => Number(id.slice(id.lastIndexOf("-") + 1));
const numbersOf = (listed: Listed) =>
  listed.items.map((item) => numberOf(item.id));

async function open() {
  const f = guardFixture({ ...env });
  expect((await f.send(probe, {})).status).toBe(200);
  const device = await f.send("devices", {
    device: "laptop",
    session: "fixture",
    ttlMs: 3_600_000,
  });
  expect(device.status).toBe(200);
  return {
    f,
    token: (device.body as { value: { token: string } }).value.token,
  };
}

async function seed(f: Fixture, count: number) {
  for (let first = 1; first <= count; first += 10) {
    const events = Array.from(
      { length: Math.min(10, count - first + 1) },
      (_v, index) => {
        const n = first + index;
        const createdAt = iso(n === 2 || n === 10 ? time + 1000 : time + n);
        const value = {
          id: `work-${n}`,
          title: `Issue ${n}`,
          status: n % 10 === 0 ? "closed" : "open",
          labels: [],
          dependsOn: [],
          createdAt,
          prefix: "forge",
        };
        return { key: `r${n}`, revision: 1, value };
      },
    );
    const reply = await f.send(`${probe}/commits`, {
      frames: [
        {
          operation: "fixture.put",
          time,
          events,
          changes: events.map(({ key, revision, value }) => ({
            key,
            value: { revision, value },
          })),
        },
      ],
    });
    expect(reply.status).toBe(200);
  }
}

const ownerHeaders = () => ({
  "X-Forge-Owner": owner,
  "X-Forge-Owner-Expires": String(Date.now() + 60_000),
});

async function list(f: Fixture, input: Record<string, unknown>) {
  const reply = await f.send(
    "mcp",
    {
      op: "issue.list",
      requestId: "mcp-list",
      input,
      context: { actor },
    },
    ownerHeaders(),
  );
  expect(reply.status).toBe(200);
  return (reply.body as { result: Listed }).result;
}

async function claim(f: Fixture, token: string, n: number, ttlSeconds: number) {
  const reply = await f.send(
    "command",
    {
      op: "issue.claim",
      requestId: `claim-${n}`,
      input: { id: `forge-${n}`, ttlSeconds },
      context: { actor, session },
    },
    { authorization: `Bearer ${token}` },
  );
  expect(reply.status).toBe(200);
}

test("MCP issue_list defaults to fifty newest rows and next round-trips the rest", async () => {
  const { f } = await open();
  await seed(f, 60);
  const first = await list(f, {});
  expect(first.items).toHaveLength(50);
  expect(first.truncated).toBe(true);
  expect(typeof first.next).toBe("string");
  expect(numbersOf(first)).toEqual([
    10,
    2,
    ...Array.from({ length: 48 }, (_v, index) => 60 - index),
  ]);
  const second = await list(f, { after: first.next });
  expect(numbersOf(second)).toEqual([12, 11, 9, 8, 7, 6, 5, 4, 3, 1]);
  expect(second.truncated).toBe(false);
  expect(second.next).toBeUndefined();
  const all = [...numbersOf(first), ...numbersOf(second)];
  expect(new Set(all).size).toBe(60);
  expect(all.toSorted((a, b) => a - b)).toEqual(
    Array.from({ length: 60 }, (_v, index) => index + 1),
  );
});

test("MCP issue_list keeps status, ready and stale filters and numeric id order", async () => {
  const { f, token } = await open();
  await seed(f, 60);
  await claim(f, token, 3, 60);
  await claim(f, token, 4, 3600);
  setSystemTime(time + 60_000);
  const closed = await list(f, { status: "closed" });
  expect(numbersOf(closed).toSorted((a, b) => a - b)).toEqual([
    10, 20, 30, 40, 50, 60,
  ]);
  const stale = await list(f, { stale: true });
  expect(numbersOf(stale)).toEqual([3]);
  const ready = await list(f, { ready: true, limit: 100 });
  expect(ready.items).toHaveLength(53);
  expect(numbersOf(ready)).toContain(3);
  expect(numbersOf(ready)).not.toContain(4);
  for (const id of [10, 20, 30, 40, 50, 60])
    expect(numbersOf(ready)).not.toContain(id);
  const byId = await list(f, { order: "id", limit: 5 });
  expect(numbersOf(byId)).toEqual([1, 2, 3, 4, 5]);
  expect(byId.truncated).toBe(true);
  const rest = await list(f, { order: "id", limit: 5, after: byId.next });
  expect(numbersOf(rest)).toEqual([6, 7, 8, 9, 10]);
});
