import { createHash } from "node:crypto";
import { timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { guardFixture, newKey, noWrites, probe } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 30_000;
const time = Date.parse("2026-11-20T12:00:00.000Z");
const ttlMs = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const env = {
  FORGE_CLOUD_PROJECT: "a",
  FORGE_CLOUD_ID_PREFIX: "forge",
  ADMIN_TOKEN: newKey(),
};
const actor = { kind: "agent", id: "fixture" };
const session = { id: "fixture" };
const ops = ["issue.list", "issue.ready", "issue.blocked", "issue.stale"];

type Fixture = ReturnType<typeof guardFixture>;
type Answer = { status: number; body: unknown };
type Token = { id: string; token: string };
type Backend = Awaited<ReturnType<typeof open>>;
type Listed = {
  next?: string;
  items: { id: string; dependsOn?: string[] }[];
  truncated: boolean;
};
type Seed = { n: number; over?: Record<string, unknown> };

const codeOf = (a: Answer) =>
  (a.body as { error?: { code: string } }).error?.code;
const resultOf = (a: Answer) => (a.body as { result: Listed }).result;
const bearer = (t: Token) => ({ authorization: `Bearer ${t.token}` });
const idsOf = ({ items, truncated }: Listed) =>
  items.map((item) => item.id.slice(item.id.lastIndexOf("-") + 1)).join(",") +
  (truncated ? "+" : "");

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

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
    f.env.FORGE_CLOUD_ID_PREFIX = prefix;
    restart();
  };
  return { kind, f, token, run, restart, reprefix };
}

async function both() {
  const [v2, v3] = [await open("v2"), await open("v3")];
  return { v2, v3 };
}

const create = (n: number, over: Record<string, unknown> = {}) => ({
  op: "issue.create",
  requestId: `create-${n}`,
  input: { title: `Issue ${n}`, ...over },
  context: { actor },
});
const claim = (n: number) => ({
  op: "issue.claim",
  requestId: `claim-${n}`,
  input: { id: `forge-${n}`, ttlSeconds: 60 },
  context: { actor, session },
});
const update = (n: number, fields: Record<string, unknown>) => ({
  op: "issue.update",
  requestId: `update-${n}`,
  input: { id: `forge-${n}`, expectRevision: 1, ...fields },
  context: { actor, session, leaseGeneration: 1 },
});
const read = (op: string, input: object = {}) => ({
  op,
  requestId: "read",
  input,
  context: { actor },
});

async function same(v2: Backend, v3: Backend, body: object) {
  const expected = await v2.run(body);
  const actual = await v3.run(body);
  expect(actual).toEqual(expected);
  return actual;
}

function seedValue({ n, over = {} }: Seed) {
  return {
    id: `work-${n}`,
    title: `Issue ${n}`,
    status: "open",
    labels: [],
    dependsOn: [],
    createdAt: iso(time),
    prefix: "forge",
    ...over,
  };
}

async function seed(b: Backend, rows: readonly Seed[]) {
  if (b.kind === "v3") {
    const events = rows.map((row) => ({
      key: `r${row.n}`,
      revision: 1,
      value: seedValue(row),
    }));
    const reply = await b.f.send(`${probe}/commits`, {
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
    return;
  }
  expect((await b.run(create(1))).status).toBe(200);
  b.f.db.run(
    "DELETE FROM state_records WHERE namespace='forge/work' AND key>='issue:' AND key<'issue;'",
  );
  for (const row of rows) {
    const value = seedValue(row);
    b.f.db.run(
      "INSERT INTO state_records(namespace,key,revision,body) VALUES (?,?,?,?)",
      [
        "forge/work",
        `issue:work-${row.n}`,
        1,
        JSON.stringify({
          namespace: "forge/work",
          key: `issue:work-${row.n}`,
          revision: 1,
          value,
          updatedAt: value.createdAt,
          updatedBy: actor,
        }),
      ],
    );
  }
}

const graph: readonly Seed[] = [
  {
    n: 1,
    over: {
      dependsOn: ["work-2"],
      labels: ["a"],
      kind: "task",
      createdAt: iso(time - 1000),
    },
  },
  { n: 2, over: { status: "closed", createdAt: iso(time - 500) } },
  {
    n: 3,
    over: {
      dependsOn: ["work-9"],
      labels: ["a", "c"],
      kind: "task",
      createdAt: iso(time + 10),
    },
  },
  {
    n: 4,
    over: {
      dependsOn: ["work-3"],
      labels: ["c"],
      kind: "bug",
      parent: "work-2",
      createdAt: iso(time + 20),
    },
  },
  {
    n: 5,
    over: { labels: ["b"], kind: "bug", createdAt: iso(time + 30) },
  },
  {
    n: 6,
    over: {
      status: "closed",
      dependsOn: ["work-9"],
      createdAt: iso(time + 40),
    },
  },
];

async function seeded() {
  const { v2, v3 } = await both();
  await seed(v2, graph);
  await seed(v3, graph);
  return { v2, v3 };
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

test(
  "the list family through the ordinary command route returns the v2 wrapper for the same history",
  async () => {
    const { v2, v3 } = await both();
    using _a = v2.f.db;
    using _b = v3.f.db;
    for (let n = 1; n <= 10; n++)
      for (const b of [v2, v3])
        expect(
          (
            await b.run(
              create(n, {
                kind: n % 2 === 0 ? "bug" : "task",
                labels: [n % 2 === 0 ? "even" : "odd"],
              }),
            )
          ).status,
        ).toBe(200);
    for (const [op, input, want] of [
      ["issue.list", {}, "1,10,2,3,4,5,6,7,8,9"],
      ["issue.list", { limit: 4 }, "1,10,2,3+"],
      ["issue.list", { kind: "bug" }, "10,2,4,6,8"],
      ["issue.list", { label: ["even"] }, "10,2,4,6,8"],
      ["issue.list", { createdSince: iso(time + 1) }, ""],
      ["issue.ready", {}, "1,10,2,3,4,5,6,7,8,9"],
      ["issue.ready", { ready: false }, "1,10,2,3,4,5,6,7,8,9"],
      ["issue.blocked", {}, ""],
      ["issue.stale", {}, ""],
    ] as const) {
      const actual = await same(v2, v3, read(op, input));
      expect(actual.status).toBe(200);
      expect(idsOf(resultOf(actual))).toBe(want);
    }
    const first = resultOf(
      await same(v2, v3, read("issue.list", { limit: 1 })),
    );
    expect(
      idsOf(
        resultOf(await same(v2, v3, read("issue.list", { after: first.next }))),
      ),
    ).toBe("10,2,3,4,5,6,7,8,9");
    const page = await same(v2, v3, read("issue.list"));
    expect(page.body).toMatchObject({ ok: true, op: "issue.list" });
    for (const item of resultOf(page).items)
      for (const hidden of ["prefix", "closeReason", "digest"])
        expect(Object.hasOwn(item, hidden)).toBe(false);
  },
  timeout,
);

test(
  "a project shows its issues under its own listed prefix",
  async () => {
    for (const [prefixes, id] of [
      ["a=my-project", "my-project-1"],
      ["other=my-project", "forge-1"],
    ] as const) {
      const { f, run, restart } = await open("v3");
      using _db = f.db;
      f.env.FORGE_CLOUD_ID_PREFIXES = prefixes;
      restart();
      const created = await run(create(1));
      expect(created).toMatchObject({ status: 200, body: { result: { id } } });
      const listed = await run(read("issue.list"));
      expect(resultOf(listed).items.map((item) => item.id)).toEqual([id]);
    }
  },
  timeout,
);

test(
  "ready, blocked, stale, filters, leases, order and limits agree with v2",
  async () => {
    const { v2, v3 } = await seeded();
    using _a = v2.f.db;
    using _b = v3.f.db;
    for (const [op, input, want] of [
      ["issue.list", {}, "1,2,3,4,5,6"],
      ["issue.list", { limit: 3 }, "1,2,3+"],
      ["issue.list", { kind: "bug" }, "4,5"],
      ["issue.list", { label: ["a"] }, "1,3"],
      ["issue.list", { labels: ["a", "c"] }, "3"],
      ["issue.list", { status: "closed" }, "2,6"],
      ["issue.list", { parent: "none" }, "1,2,3,5,6"],
      ["issue.list", { parent: "forge-2" }, "4"],
      ["issue.list", { createdSince: iso(time) }, "3,4,5,6"],
      ["issue.list", { ready: true }, "1,5"],
      ["issue.ready", {}, "1,5"],
      ["issue.ready", { kind: "bug" }, "5"],
      ["issue.blocked", {}, "3,4"],
      ["issue.blocked", { parent: "forge-2" }, "4"],
      ["issue.blocked", { status: "closed" }, ""],
      ["issue.stale", {}, ""],
    ] as const) {
      const actual = await same(v2, v3, read(op, input));
      expect(actual.status).toBe(200);
      expect(idsOf(resultOf(actual))).toBe(want);
    }
    for (const b of [v2, v3]) {
      expect((await b.run(claim(1))).status).toBe(200);
      expect((await b.run(claim(5))).status).toBe(200);
    }
    setSystemTime(time + 59_000);
    for (const [op, want] of [
      ["issue.ready", ""],
      ["issue.stale", ""],
    ] as const) {
      const actual = await same(v2, v3, read(op));
      expect(idsOf(resultOf(actual))).toBe(want);
    }
    setSystemTime(time + 60_000);
    for (const [op, want] of [
      ["issue.ready", "1,5"],
      ["issue.stale", "1,5"],
    ] as const) {
      const actual = await same(v2, v3, read(op));
      expect(idsOf(resultOf(actual))).toBe(want);
    }
    for (const [filters, want] of [
      [{ ready: true }, "1,5"],
      [{ blocked: true }, "3,4"],
      [{ stale: true }, "1,5"],
      [{ label: ["a"] }, "1,3"],
      [{ labels: ["a"] }, "1,3"],
      [{ kind: "bug" }, "4,5"],
      [{ status: "closed" }, "2,6"],
      [{ parent: "none" }, "1,2,3,5,6"],
      [{ createdSince: iso(time) }, "3,4,5,6"],
    ] as const) {
      const page = (input: object) =>
        same(v2, v3, read("issue.list", { ...filters, ...input })).then(
          resultOf,
        );
      const first = await page({ limit: 1 });
      expect(first.next).toBeString();
      expect(idsOf(await page({ after: first.next }))).toBe(want.slice(2));
    }
    const stale = await same(v2, v3, read("issue.stale"));
    for (const item of resultOf(stale).items)
      expect(Object.hasOwn(item, "lease")).toBe(false);
  },
  timeout,
);

test(
  "issue.list ready, blocked and stale predicates match local issue.list on the same seeded graph",
  async () => {
    const b = await open("v3");
    using _db = b.f.db;
    const rows = [...graph, { n: 7, over: { labels: ["b"] } }, { n: 8 }];
    await seed(b, rows);
    const globals = globalThis as Record<string, unknown>;
    const hadFail = "fail" in globals;
    const previousFail = globals.fail;
    globals.fail = (code: string) => {
      throw new Error(code);
    };
    try {
      const operations = require(
        resolve(import.meta.dirname, "../../src/blocks/work/entry.cts"),
      ) as Record<
        string,
        (call: {
          input: Record<string, unknown>;
          services: unknown;
          config?: unknown;
        }) => Listed
      >;
      let localNow = time;
      const leases: Record<string, { expiresAt: string; releasedAt?: string }> =
        {};
      const records = rows.map((row) => {
        const value = seedValue(row);
        return {
          key: `issue:${value.id}`,
          revision: 1,
          updatedAt: value.createdAt,
          value,
        };
      });
      const services = {
        crypto: {
          sha256: (text: string) =>
            createHash("sha256").update(text).digest("hex"),
        },
        state: {
          count: (prefix: string) =>
            records.filter((row) => row.key.startsWith(prefix)).length,
          maxNumber: (prefix: string) =>
            records
              .filter((row) => row.key.startsWith(prefix))
              .reduce(
                (max, row) =>
                  Math.max(max, Number(/\d+$/.exec(row.key)?.[0] ?? 0)),
                0,
              ),
          list: (prefix = "") =>
            records.filter((row) => row.key.startsWith(prefix)),
          get: (key: string) => records.find((record) => record.key === key),
          lease: (key: string) => leases[key.slice("issue:".length)],
          acquire: () => undefined,
          now: () => localNow,
        },
      };
      for (const labelOrder of [undefined, ["b", "a"], ["a", "b"]]) {
        for (const input of [{ limit: 1 }, { limit: 3 }, {}]) {
          const local = operations["issue.ready"]!({
            input,
            services,
            config: { labelOrder },
          });
          const remote = await b.f.send("command", read("issue.ready", input), {
            ...bearer(b.token),
            ...(labelOrder
              ? {
                  "x-forge-label-order": encodeURIComponent(
                    JSON.stringify(labelOrder),
                  ),
                }
              : {}),
          });
          expect(remote.status).toBe(200);
          expect(idsOf(resultOf(remote))).toBe(idsOf(local));
        }
      }
      const localIds = (input: Record<string, unknown>) =>
        operations["issue.list"]!({ input, services })
          .items.map((item) => item.id.slice(item.id.lastIndexOf("-") + 1))
          .join(",");
      const v3Ids = async (input: Record<string, unknown>) =>
        idsOf(resultOf(await b.run(read("issue.list", input))));
      for (const input of [{ ready: true }, { blocked: true }, { stale: true }])
        expect(await v3Ids(input)).toBe(localIds(input));
      for (const n of [1, 5]) expect((await b.run(claim(n))).status).toBe(200);
      for (const n of [1, 5])
        leases[`work-${n}`] = { expiresAt: iso(time + 60_000) };
      setSystemTime(time + 60_000);
      localNow = time + 60_000;
      for (const input of [{ ready: true }, { blocked: true }, { stale: true }])
        expect(await v3Ids(input)).toBe(localIds(input));
    } finally {
      if (hadFail) globals.fail = previousFail;
      else delete globals.fail;
    }
  },
  timeout,
);

test(
  "list projects updates, restarts, checkpoints and historical prefixes as v2 does",
  async () => {
    const { v2, v3 } = await seeded();
    using _a = v2.f.db;
    using _b = v3.f.db;
    for (const b of [v2, v3]) expect((await b.run(claim(1))).status).toBe(200);
    setSystemTime(time + 1000);
    for (const b of [v2, v3])
      expect(
        (await b.run(update(1, { title: "Changed", labels: ["a", "fresh"] })))
          .status,
      ).toBe(200);
    const warm = await same(v2, v3, read("issue.list", { label: ["fresh"] }));
    expect(idsOf(resultOf(warm))).toBe("1");
    expect(resultOf(warm).items[0]).toMatchObject({
      title: "Changed",
      revision: 2,
      updatedAt: iso(time + 1000),
    });
    v3.restart();
    expect(
      await same(v2, v3, read("issue.list", { label: ["fresh"] })),
    ).toEqual(warm);
    for (let more = true; more;) {
      const reply = await v3.f.send(`${probe}/checkpoint`, {});
      expect(reply.status).toBe(200);
      more = (reply.body as { value: { more: boolean } }).value.more;
    }
    v3.restart();
    expect(
      await same(v2, v3, read("issue.list", { label: ["fresh"] })),
    ).toEqual(warm);
    for (const b of [v2, v3]) b.reprefix("next");
    const renamed = await same(v2, v3, read("issue.list"));
    expect(resultOf(renamed).items[0]).toMatchObject({
      id: "next-1",
      dependsOn: ["next-2"],
    });
    const child = await same(v2, v3, read("issue.list", { parent: "forge-2" }));
    expect(idsOf(resultOf(child))).toBe("4");
  },
  timeout,
);

test(
  "list returns the update's time after the update outcome is replaced by a later refusal",
  async () => {
    const f = guardFixture({ ...env });
    using _db = f.db;
    expect((await f.send(probe, {})).status).toBe(200);
    const firstExpiry = time + 60_000;
    const retryExpiry = firstExpiry + 1000;
    const owner = (expiresAt: number) => ({
      "X-Forge-Owner": "laptop",
      "X-Forge-Owner-Expires": String(expiresAt),
    });
    const run = (body: object, expiresAt: number) =>
      f.send(`${probe}/command`, body, owner(expiresAt));
    const patch = update(1, { title: "Changed" });
    expect((await run(create(1), firstExpiry)).status).toBe(200);
    expect((await run(claim(1), firstExpiry)).status).toBe(200);
    setSystemTime(time + 1000);
    expect((await run(patch, firstExpiry)).status).toBe(200);
    setSystemTime(firstExpiry);
    const replaced = await run(patch, retryExpiry);
    expect([replaced.status, codeOf(replaced)]).toEqual([409, "LEASE_EXPIRED"]);
    const reply = await run(read("issue.list"), retryExpiry);
    expect(reply.status).toBe(200);
    expect(resultOf(reply).items[0]).toMatchObject({
      id: "forge-1",
      title: "Changed",
      revision: 2,
      updatedAt: iso(time + 1000),
    });
  },
  timeout,
);

test(
  "the list family refuses bad input with the same status and error as v2",
  async () => {
    const { v2, v3 } = await seeded();
    using _a = v2.f.db;
    using _b = v3.f.db;
    for (const op of ops)
      for (const input of [
        { extra: 1 },
        { createdSince: "yesterday" },
        { limit: 1.5 },
        { limit: 0 },
        { limit: 1001 },
        { parent: "forge-x" },
        { parent: "zz-1" },
      ]) {
        const actual = await same(v2, v3, read(op, input));
        expect(actual.status).toBeGreaterThanOrEqual(400);
      }
    const bad = await v3.run(read("issue.list", { extra: 1 }));
    expect([bad.status, codeOf(bad)]).toEqual([400, "INPUT_INVALID"]);
  },
  timeout,
);

test(
  "the list family writes no rows and opens no v2 table on a v3 root",
  async () => {
    const b = await open("v3");
    using _db = b.f.db;
    await seed(b, graph);
    const frames = commitCount(b.f);
    const effects = b.f.observeEffects();
    for (const op of ops) expect((await b.run(read(op))).status).toBe(200);
    expect(effects()).toEqual(noWrites);
    expect(commitCount(b.f)).toBe(frames);
    expect(
      b.f.db
        .query(
          "SELECT name FROM sqlite_schema WHERE name GLOB 'state_*' OR name GLOB 'domain_cloud_*'",
        )
        .all(),
    ).toEqual([{ name: "domain_cloud_pragma" }]);
  },
  timeout,
);

test(
  "a revoked or expired token is refused before any image read",
  async () => {
    const b = await open("v3");
    using _db = b.f.db;
    await seed(b, [{ n: 1 }]);
    const short = await issue(b.f, 1000);
    const fresh = await issue(b.f);
    expect((await b.f.send("revoke", { id: b.token.id })).status).toBe(200);
    setSystemTime(time + 3000);
    b.restart();
    const seen = statements(b.f);
    const effects = b.f.observeEffects();
    const revoked = await b.run(read("issue.list"), b.token);
    expect([revoked.status, codeOf(revoked)]).toEqual([401, "AUTH_REVOKED"]);
    const expired = await b.run(read("issue.ready"), short);
    expect([expired.status, codeOf(expired)]).toEqual([401, "AUTH_EXPIRED"]);
    expect(imageReads(seen)).toEqual([]);
    expect(effects()).toEqual(noWrites);
    expect((await b.run(read("issue.stale"), fresh)).status).toBe(200);
    expect(imageReads(seen).length).toBeGreaterThan(0);
  },
  timeout,
);

test(
  "only v3 ready reads a validated label order header",
  async () => {
    for (const kind of ["v2", "v3"] as const) {
      const b = await open(kind);
      using _db = b.f.db;
      const label = "优先, high";
      await seed(b, [...graph, { n: 7, over: { labels: [label] } }]);
      const body = read("issue.ready", { limit: 1 });
      const send = (header: string, command: object = body) =>
        b.f.send("command", command, {
          ...bearer(b.token),
          "x-forge-label-order": header,
        });
      const answer = await send(encodeURIComponent(JSON.stringify([label])));
      expect(idsOf(resultOf(answer))).toBe(kind === "v2" ? "1+" : "7+");
      expect((await send("%", read("issue.list", {}))).body).toEqual(
        (await b.run(read("issue.list", {}))).body,
      );
      if (kind === "v2") continue;
      expect(codeOf(await b.run({ ...body, labelOrder: ["b"] }))).toBe(
        "INPUT_INVALID",
      );
      for (const header of [
        "%",
        "bad",
        "%20".repeat(1400) + "[]",
        ...[
          null,
          1,
          "b",
          [""],
          [false],
          ["x", "x"],
          ["x".repeat(101)],
          Array.from({ length: 65 }, (_, i) => String(i)),
        ].map((value) => encodeURIComponent(JSON.stringify(value))),
      ])
        expect(codeOf(await send(header))).toBe("INPUT_INVALID");
    }
  },
  timeout,
);

test(
  "hosted continuation resumes in stored order across writes and allows a new limit",
  async () => {
    const { v2, v3 } = await both();
    using _a = v2.f.db;
    using _b = v3.f.db;
    for (const b of [v2, v3])
      for (const n of [1, 2, 3])
        expect((await b.run(create(n, { kind: "bug" }))).status).toBe(200);
    const list = (input: object) => same(v2, v3, read("issue.list", input));
    const plain = resultOf(await list({ limit: 1 }));
    expect(plain.next).toMatch(/^work-1:[a-f0-9]{64}$/);
    const middle = resultOf(await list({ limit: 1, after: plain.next }));
    expect(idsOf(middle)).toBe("2+");
    expect(idsOf(resultOf(await list({ after: middle.next })))).toBe("3");
    const first = resultOf(await list({ kind: "bug", limit: 1 }));
    expect(first.next).toMatch(/^work-1:[a-f0-9]{64}$/);
    const after = first.next;
    for (const input of [{ after }, { after: after + "x", kind: "bug" }])
      expect(codeOf(await list(input))).toBe("INPUT_INVALID");
    for (const b of [v2, v3])
      expect((await b.run(create(4, { kind: "task" }))).status).toBe(200);
    expect(idsOf(resultOf(await list({ after: plain.next })))).toBe("2,3,4");
    for (const b of [v2, v3]) {
      expect((await b.run(claim(2))).status).toBe(200);
      expect((await b.run(update(2, { title: "Revised" }))).status).toBe(200);
    }
    const open = resultOf(await list({ status: "open", limit: 1 }));
    for (const b of [v2, v3])
      expect(
        (
          await b.run({
            op: "issue.close",
            requestId: "close",
            input: { id: "forge-2", withoutReceipt: "duplicate" },
            context: { actor, session, leaseGeneration: 1 },
          })
        ).status,
      ).toBe(200);
    expect(
      idsOf(resultOf(await list({ status: "open", after: open.next }))),
    ).toBe("3,4");
    const last = resultOf(await list({ after, kind: "bug", limit: 2 }));
    expect(last.items[0]).toMatchObject({ title: "Revised" });
    expect(idsOf(last)).toBe("2,3");
    expect(last.next).toBeUndefined();
    for (const b of [v2, v3])
      expect((await b.run(create(5, { kind: "bug" }))).status).toBe(200);
    expect(idsOf(resultOf(await list({ after, kind: "bug" })))).toBe("2,3,5");
  },
  timeout,
);
