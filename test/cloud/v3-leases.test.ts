import { timingSafeEqual } from "node:crypto";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { signRow } from "../../cloud/src/v3-seal.ts";
import { canonicalJson } from "../../src/core/config/pointer.ts";
import { guardFixture, newKey, noWrites, probe } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 30_000;
const time = Date.parse("2026-11-20T12:00:00.000Z");
const ttlMs = 3_600_000;
const leaseMs = 60_000;
const env = {
  FORGE_CLOUD_PROJECT: "a",
  FORGE_CLOUD_ID_PREFIX: "forge",
  ADMIN_TOKEN: newKey(),
};
const actor = { kind: "agent", id: "fixture" };
const holderFor = (device = "laptop", id = "fixture") => ({
  actor,
  session: { id, device },
});

type Fixture = ReturnType<typeof guardFixture>;
type Answer = { status: number; body: unknown };
type Token = { id: string; token: string };

const codeOf = (a: Answer) =>
  (a.body as { error?: { code: string } }).error?.code;
const bearer = (t: Token) => ({ authorization: `Bearer ${t.token}` });

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

async function issue(
  f: Fixture,
  device = "laptop",
  sessionId = "fixture",
  ttl = ttlMs,
): Promise<Token> {
  const reply = await f.send("devices", {
    device,
    session: sessionId,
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
  const raw = (
    route: string,
    body: unknown,
    t: Token = token,
  ): Promise<Answer> => f.send(route, body, bearer(t));
  const claim = (
    subject: string,
    t: Token = token,
    over: Record<string, unknown> = {},
  ): Promise<Answer> =>
    raw(
      "claim",
      {
        subject,
        holder: holderFor(),
        requestId: `claim-${subject}`,
        ttlMs: leaseMs,
        ...over,
      },
      t,
    );
  const renew = (
    subject: string,
    generation: number,
    t: Token = token,
    over: Record<string, unknown> = {},
  ): Promise<Answer> =>
    raw(
      "renew",
      {
        subject,
        holder: holderFor(),
        requestId: `renew-${subject}`,
        generation,
        ttlMs: leaseMs,
        ...over,
      },
      t,
    );
  const release = (
    subject: string,
    generation: number,
    t: Token = token,
    over: Record<string, unknown> = {},
  ): Promise<Answer> =>
    raw(
      "release",
      {
        subject,
        holder: holderFor(),
        requestId: `release-${subject}`,
        generation,
        ...over,
      },
      t,
    );
  const holder = (subject: string, t: Token = token): Promise<Answer> =>
    f.send(`holder?subject=${subject}`, undefined, bearer(t));
  const restart = () => f.restart(kind === "v3");
  return { kind, f, token, raw, claim, renew, release, holder, restart };
}

async function both() {
  const [v2, v3] = [await open("v2"), await open("v3")];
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
  "raw claim, holder, renew and release agree with v2 on the same history",
  async () => {
    const { v2, v3 } = await both();
    using _a = v2.f.db;
    using _b = v3.f.db;
    for (const b of [v2, v3]) {
      const claimed = await b.claim("issue:a");
      expect(claimed.status).toBe(200);
      expect(claimed.body).toMatchObject({
        ok: true,
        value: { subject: "issue:a", generation: 1 },
      });
    }
    expect(await v3.holder("issue:a")).toEqual(await v2.holder("issue:a"));
    for (const b of [v2, v3]) {
      const renewed = await b.renew("issue:a", 1);
      expect(renewed.status).toBe(200);
    }
    expect(await v3.holder("issue:a")).toEqual(await v2.holder("issue:a"));
    for (const b of [v2, v3]) {
      const released = await b.release("issue:a", 1);
      expect(released.status).toBe(200);
      expect(released.body).toMatchObject({
        ok: true,
        value: { subject: "issue:a" },
      });
    }
    expect(await v3.holder("issue:a")).toEqual(await v2.holder("issue:a"));
    expect(await v3.holder("issue:missing")).toEqual(
      await v2.holder("issue:missing"),
    );
  },
  timeout,
);

test(
  "raw leases agree warm, after restart and after checkpoint",
  async () => {
    const { v2, v3 } = await both();
    using _a = v2.f.db;
    using _b = v3.f.db;
    for (const b of [v2, v3]) {
      expect((await b.claim("issue:a")).status).toBe(200);
      expect((await b.claim("issue:b")).status).toBe(200);
      expect((await b.renew("issue:a", 1)).status).toBe(200);
    }
    const warmClaim = await v3.claim("issue:c");
    expect(warmClaim).toEqual(await v2.claim("issue:c"));
    expect(await v3.holder("issue:a")).toEqual(await v2.holder("issue:a"));
    v3.restart();
    expect(await v3.holder("issue:a")).toEqual(await v2.holder("issue:a"));
    expect(await v3.claim("issue:d")).toEqual(await v2.claim("issue:d"));
    for (let more = true; more;) {
      const reply = await v3.f.send(`${probe}/checkpoint`, {});
      expect(reply.status).toBe(200);
      more = (reply.body as { value: { more: boolean } }).value.more;
    }
    v3.restart();
    expect(await v3.holder("issue:a")).toEqual(await v2.holder("issue:a"));
    expect(await v3.holder("issue:d")).toEqual(await v2.holder("issue:d"));
    expect(await v3.renew("issue:d", 1)).toEqual(await v2.renew("issue:d", 1));
    expect(await v3.release("issue:a", 1)).toEqual(
      await v2.release("issue:a", 1),
    );
  },
  timeout,
);

test(
  "a replayed request id returns the same answer on v2 and v3",
  async () => {
    const { v2, v3 } = await both();
    using _a = v2.f.db;
    using _b = v3.f.db;
    for (const b of [v2, v3]) {
      const first = await b.raw(
        "claim",
        {
          subject: "issue:replay",
          holder: holderFor(),
          requestId: "same-id",
          ttlMs: leaseMs,
        },
        b.token,
      );
      expect(first.status).toBe(200);
      const effects = b.f.observeEffects();
      const frames = b.kind === "v3" ? commitCount(b.f) : 0;
      const second = await b.raw(
        "claim",
        {
          subject: "issue:replay",
          holder: holderFor(),
          requestId: "same-id",
          ttlMs: leaseMs,
        },
        b.token,
      );
      expect(second).toEqual(first);
      expect(effects()).toEqual(noWrites);
      if (b.kind === "v3") expect(commitCount(b.f)).toBe(frames);
    }
    expect(await v3.holder("issue:replay")).toEqual(
      await v2.holder("issue:replay"),
    );
  },
  timeout,
);

test(
  "invalid input is refused the same way as v2",
  async () => {
    const { v2, v3 } = await both();
    using _a = v2.f.db;
    using _b = v3.f.db;
    const badClaims: Record<string, unknown>[] = [
      { subject: "", requestId: "x", holder: holderFor(), ttlMs: leaseMs },
      {
        subject: "issue:x",
        requestId: "bad id!",
        holder: holderFor(),
        ttlMs: leaseMs,
      },
      { subject: "issue:x", requestId: "x", holder: {}, ttlMs: leaseMs },
      {
        subject: "issue:x",
        requestId: "x",
        holder: holderFor("tablet"),
        ttlMs: leaseMs,
      },
      { subject: "issue:x", requestId: "x", holder: holderFor(), ttlMs: 0 },
      {
        subject: "issue:x",
        requestId: "x",
        holder: holderFor(),
        ttlMs: 90_000_000,
      },
      { subject: "issue:x", requestId: "x", holder: holderFor() },
    ];
    for (const [index, over] of badClaims.entries()) {
      const body = {
        subject: "issue:x",
        holder: holderFor(),
        requestId: `bad-${index}`,
        ttlMs: leaseMs,
        ...over,
      };
      const expected = await v2.raw("claim", body);
      const actual = await v3.raw("claim", body);
      expect([index, actual]).toEqual([index, expected]);
      expect(actual.status).toBeGreaterThanOrEqual(400);
    }
    const badRenews: Record<string, unknown>[] = [
      { generation: 0 },
      { generation: 1.5 },
      { ttlMs: 0 },
      {},
    ];
    for (const [index, over] of badRenews.entries()) {
      const body = {
        subject: "issue:x",
        holder: holderFor(),
        requestId: `bad-renew-${index}`,
        generation: 1,
        ttlMs: leaseMs,
        ...over,
      };
      if (!("generation" in over) && index === 3)
        delete (body as Record<string, unknown>).generation;
      const expected = await v2.raw("renew", body);
      const actual = await v3.raw("renew", body);
      expect([index, actual]).toEqual([index, expected]);
    }
    const badReleases = [{ generation: 0 }, {}];
    for (const [index, over] of badReleases.entries()) {
      const body: Record<string, unknown> = {
        subject: "issue:x",
        holder: holderFor(),
        requestId: `bad-release-${index}`,
        generation: 1,
        ...over,
      };
      if (index === 1) delete body.generation;
      const expected = await v2.raw("release", body);
      const actual = await v3.raw("release", body);
      expect([index, actual]).toEqual([index, expected]);
    }
    const badHolder = await v3.holder("");
    expect(badHolder).toEqual(await v2.holder(""));
    expect([badHolder.status, codeOf(badHolder)]).toEqual([
      400,
      "INPUT_INVALID",
    ]);
    const conflictV2 = await v2.raw("claim", {
      subject: "issue:conflict",
      holder: holderFor(),
      requestId: "conflict",
      ttlMs: leaseMs,
    });
    expect(conflictV2.status).toBe(200);
    const conflictV3 = await v3.raw("claim", {
      subject: "issue:conflict",
      holder: holderFor(),
      requestId: "conflict",
      ttlMs: leaseMs,
    });
    expect(conflictV3.status).toBe(200);
    const changedV2 = await v2.raw("claim", {
      subject: "issue:conflict",
      holder: holderFor(),
      requestId: "conflict",
      ttlMs: leaseMs / 2,
    });
    const changedV3 = await v3.raw("claim", {
      subject: "issue:conflict",
      holder: holderFor(),
      requestId: "conflict",
      ttlMs: leaseMs / 2,
    });
    expect(changedV3).toEqual(changedV2);
    expect([changedV3.status, codeOf(changedV3)]).toEqual([
      409,
      "INPUT_CONFLICT",
    ]);
  },
  timeout,
);

test(
  "a revoked or expired token is refused before any image read with no writes",
  async () => {
    const b = await open("v3");
    using _db = b.f.db;
    expect((await b.claim("issue:a")).status).toBe(200);
    const short = await issue(b.f, "laptop", "fixture", 1000);
    const fresh = await issue(b.f);
    expect((await b.f.send("revoke", { id: b.token.id })).status).toBe(200);
    setSystemTime(time + 3000);
    b.restart();
    const seen = statements(b.f);
    const effects = b.f.observeEffects();
    const revokedClaim = await b.raw(
      "claim",
      {
        subject: "issue:b",
        holder: holderFor(),
        requestId: "revoked-claim",
        ttlMs: leaseMs,
      },
      b.token,
    );
    expect([revokedClaim.status, codeOf(revokedClaim)]).toEqual([
      401,
      "AUTH_REVOKED",
    ]);
    const expiredClaim = await b.raw(
      "claim",
      {
        subject: "issue:b",
        holder: holderFor(),
        requestId: "expired-claim",
        ttlMs: leaseMs,
      },
      short,
    );
    expect([expiredClaim.status, codeOf(expiredClaim)]).toEqual([
      401,
      "AUTH_EXPIRED",
    ]);
    const revokedHolder = await b.holder("issue:a", b.token);
    expect([revokedHolder.status, codeOf(revokedHolder)]).toEqual([
      401,
      "AUTH_REVOKED",
    ]);
    expect(imageReads(seen)).toEqual([]);
    expect(effects()).toEqual(noWrites);
    expect((await b.holder("issue:a", fresh)).status).toBe(200);
    expect(imageReads(seen).length).toBeGreaterThan(0);
  },
  timeout,
);

test(
  "request ids are scoped to the token and sessions are bound",
  async () => {
    const b = await open("v3");
    using _db = b.f.db;
    const second = await issue(b.f);
    const first = await b.raw(
      "claim",
      {
        subject: "issue:scoped-a",
        holder: holderFor(),
        requestId: "shared",
        ttlMs: leaseMs,
      },
      b.token,
    );
    const again = await b.raw(
      "claim",
      {
        subject: "issue:scoped-b",
        holder: holderFor(),
        requestId: "shared",
        ttlMs: leaseMs,
      },
      second,
    );
    expect(first.status).toBe(200);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({
      value: { subject: "issue:scoped-b", generation: 1 },
    });
    const held = await b.raw(
      "claim",
      {
        subject: "issue:scoped-a",
        holder: holderFor(),
        requestId: "shared",
        ttlMs: leaseMs,
      },
      second,
    );
    expect([held.status, codeOf(held)]).toEqual([409, "INPUT_CONFLICT"]);
    const otherSession = await issue(b.f, "laptop", "other");
    const refused = await b.raw(
      "claim",
      {
        subject: "issue:free",
        holder: holderFor("laptop", "fixture"),
        requestId: "session-mismatch",
        ttlMs: leaseMs,
      },
      otherSession,
    );
    expect([refused.status, codeOf(refused)]).toEqual([
      403,
      "AUTH_DEVICE_MISMATCH",
    ]);
    const deviceMismatch = await b.raw(
      "claim",
      {
        subject: "issue:free",
        holder: holderFor("tablet", "fixture"),
        requestId: "device-mismatch",
        ttlMs: leaseMs,
      },
      b.token,
    );
    expect([deviceMismatch.status, codeOf(deviceMismatch)]).toEqual([
      403,
      "AUTH_DEVICE_MISMATCH",
    ]);
  },
  timeout,
);

test(
  "holder writes nothing and opens no v2 table on a v3 root",
  async () => {
    const b = await open("v3");
    using _db = b.f.db;
    expect((await b.claim("issue:a")).status).toBe(200);
    const frames = commitCount(b.f);
    const effects = b.f.observeEffects();
    expect((await b.holder("issue:a")).status).toBe(200);
    expect((await b.holder("issue:missing")).status).toBe(200);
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
  "one frame per new lease command, none for reads or replays",
  async () => {
    const b = await open("v3");
    using _db = b.f.db;
    const start = commitCount(b.f);
    expect((await b.claim("issue:a")).status).toBe(200);
    expect(commitCount(b.f)).toBe(start + 1);
    expect((await b.holder("issue:a")).status).toBe(200);
    expect(commitCount(b.f)).toBe(start + 1);
    const replay = await b.raw(
      "claim",
      {
        subject: "issue:a",
        holder: holderFor(),
        requestId: "claim-issue:a",
        ttlMs: leaseMs,
      },
      b.token,
    );
    expect(replay.status).toBe(200);
    expect(commitCount(b.f)).toBe(start + 1);
    setSystemTime(time + leaseMs / 2 + 1);
    expect((await b.renew("issue:a", 1)).status).toBe(200);
    expect(commitCount(b.f)).toBe(start + 2);
    expect((await b.release("issue:a", 1)).status).toBe(200);
    expect(commitCount(b.f)).toBe(start + 3);
  },
  timeout,
);

test(
  "device bearer 401 and owner forward paths are unchanged on v3",
  async () => {
    const b = await open("v3");
    using _db = b.f.db;
    expect((await b.claim("issue:a")).status).toBe(200);
    const missing = await b.f.fetch(
      new Request("https://fixture.example/p/a/claim", {
        method: "POST",
        body: JSON.stringify({
          subject: "issue:b",
          holder: holderFor(),
          requestId: "missing",
          ttlMs: leaseMs,
        }),
      }),
    );
    expect(missing.status).toBe(401);
    const badShape = await b.f.fetch(
      new Request("https://fixture.example/p/a/claim", {
        method: "POST",
        headers: { authorization: "Bearer nope" },
        body: JSON.stringify({
          subject: "issue:b",
          holder: holderFor(),
          requestId: "bad",
          ttlMs: leaseMs,
        }),
      }),
    );
    expect(badShape.status).toBe(403);
    const owner = await b.f.fetch(
      new Request("https://fixture.example/p/a/claim", {
        method: "POST",
        headers: {
          "X-Forge-Owner": "laptop",
          "X-Forge-Owner-Expires": String(time + ttlMs),
        },
        body: JSON.stringify({
          subject: "issue:b",
          holder: holderFor(),
          requestId: "owner",
          ttlMs: leaseMs,
        }),
      }),
    );
    expect(owner.status).toBe(403);
    const v2 = await open("v2");
    using _v2 = v2.f.db;
    const ownerV2 = await v2.f.fetch(
      new Request("https://fixture.example/p/a/claim", {
        method: "POST",
        headers: {
          "X-Forge-Owner": "phone",
          "X-Forge-Owner-Expires": String(time + ttlMs),
        },
        body: JSON.stringify({
          subject: "issue:owner-v2",
          holder: {
            actor,
            session: { id: "phone" },
          },
          requestId: "owner-v2",
          ttlMs: leaseMs,
        }),
      }),
    );
    expect(ownerV2.status).toBe(200);
  },
  timeout,
);

test(
  "with the selection off the raw route is v2 and refuses a v3 token",
  async () => {
    const b = await open("v3");
    using _db = b.f.db;
    b.restart();
    b.f.restart(false);
    const reply = await b.raw(
      "claim",
      {
        subject: "issue:off",
        holder: holderFor(),
        requestId: "off",
        ttlMs: leaseMs,
      },
      b.token,
    );
    expect([reply.status, codeOf(reply)]).toEqual([401, "AUTH_INVALID"]);
  },
  timeout,
);

test(
  "renewing an expired lease behaves as v2",
  async () => {
    const { v2, v3 } = await both();
    using _a = v2.f.db;
    using _b = v3.f.db;
    for (const b of [v2, v3]) {
      expect((await b.claim("issue:exp")).status).toBe(200);
    }
    setSystemTime(time + leaseMs);
    const expected = await v2.renew("issue:exp", 1);
    const actual = await v3.renew("issue:exp", 1);
    expect(actual).toEqual(expected);
    expect([actual.status, codeOf(actual)]).toEqual([409, "LEASE_EXPIRED"]);
    expect(await v3.holder("issue:exp")).toEqual(await v2.holder("issue:exp"));
  },
  timeout,
);

test(
  "releasing with a sibling token of the same session succeeds as v2",
  async () => {
    const { v2, v3 } = await both();
    using _a = v2.f.db;
    using _b = v3.f.db;
    for (const b of [v2, v3]) {
      const sibling = await issue(b.f);
      expect((await b.claim("issue:sib")).status).toBe(200);
      const released = await b.release("issue:sib", 1, sibling);
      expect(released.status).toBe(200);
      expect(released.body).toMatchObject({
        ok: true,
        value: { subject: "issue:sib" },
      });
    }
    expect(await v3.holder("issue:sib")).toEqual(await v2.holder("issue:sib"));
  },
  timeout,
);

test(
  "a replayed request id after expiry returns the same answer as v2",
  async () => {
    const { v2, v3 } = await both();
    using _a = v2.f.db;
    using _b = v3.f.db;
    for (const b of [v2, v3]) {
      const first = await b.raw(
        "claim",
        {
          subject: "issue:replay-exp",
          holder: holderFor(),
          requestId: "replay-exp",
          ttlMs: leaseMs,
        },
        b.token,
      );
      expect(first.status).toBe(200);
    }
    setSystemTime(time + leaseMs);
    const expected = await v2.raw(
      "claim",
      {
        subject: "issue:replay-exp",
        holder: holderFor(),
        requestId: "replay-exp",
        ttlMs: leaseMs,
      },
      v2.token,
    );
    const actual = await v3.raw(
      "claim",
      {
        subject: "issue:replay-exp",
        holder: holderFor(),
        requestId: "replay-exp",
        ttlMs: leaseMs,
      },
      v3.token,
    );
    expect([actual.status, codeOf(actual)]).toEqual([
      expected.status,
      codeOf(expected),
    ]);
    expect([actual.status, codeOf(actual)]).toEqual([409, "LEASE_STALE"]);
    const expectedError = (expected.body as { error: Record<string, unknown> })
      .error;
    const actualError = (actual.body as { error: Record<string, unknown> })
      .error;
    expect(actualError).toMatchObject({
      code: "LEASE_STALE",
      retry: "reconcile_first",
      lease: expectedError.lease,
    });
    expect(String(actualError.message)).toContain("issue:replay-exp");
    expect(String(expectedError.message)).toContain("issue:replay-exp");
  },
  timeout,
);

test(
  "a token revoked between body parse and commit ends the raw write",
  async () => {
    const b = await open("v3");
    using _db = b.f.db;
    const other = await issue(b.f);
    const frames = commitCount(b.f);
    const body = JSON.stringify({
      subject: "issue:slow",
      holder: holderFor(),
      requestId: "slow",
      ttlMs: leaseMs,
    });
    const response = await b.f.fetch(
      new Request("https://fixture.example/p/a/claim", {
        method: "POST",
        headers: bearer(other),
        body: slow(body, () => b.f.send("revoke", { id: other.id })),
      }),
    );
    expect(response.status).toBe(401);
    expect(
      ((await response.json()) as { error: { code: string } }).error.code,
    ).toBe("AUTH_REVOKED");
    expect(commitCount(b.f)).toBe(frames);
    expect((await b.holder("issue:slow")).status).toBe(200);
    expect(await b.holder("issue:slow")).toMatchObject({
      body: { ok: true, value: null },
    });
  },
  timeout,
);

test(
  "a capacity refusal at the reserve boundary writes nothing",
  async () => {
    const b = await open("v3");
    using _db = b.f.db;
    for (let index = 1; index <= 16; index++)
      expect(
        (
          await b.raw(
            "claim",
            {
              subject: `issue:cap-${index}`,
              holder: holderFor(),
              requestId: `cap-${index}`,
              ttlMs: leaseMs,
            },
            b.token,
          )
        ).status,
      ).toBe(200);
    const frames = commitCount(b.f);
    const effects = b.f.observeEffects();
    const refused = await b.raw(
      "claim",
      {
        subject: "issue:cap-17",
        holder: holderFor(),
        requestId: "cap-17",
        ttlMs: leaseMs,
      },
      b.token,
    );
    expect([refused.status, codeOf(refused)]).toEqual([
      503,
      "STORAGE_LIMIT_EXCEEDED",
    ]);
    expect(effects()).toEqual(noWrites);
    expect(commitCount(b.f)).toBe(frames);
    expect((await b.holder("issue:cap-1")).status).toBe(200);
    b.restart();
    const again = await b.raw(
      "claim",
      {
        subject: "issue:cap-17",
        holder: holderFor(),
        requestId: "cap-17",
        ttlMs: leaseMs,
      },
      b.token,
    );
    expect([again.status, codeOf(again)]).toEqual([
      503,
      "STORAGE_LIMIT_EXCEEDED",
    ]);
    expect((await b.release("issue:cap-1", 1)).status).toBe(200);
    expect((await b.holder("issue:cap-1")).body).toMatchObject({
      ok: true,
      value: { subject: "issue:cap-1", generation: 1 },
    });
  },
  timeout,
);

test(
  "a token lease frame re-signed with an extra fingerprint key is unavailable after restart",
  async () => {
    const b = await open("v3");
    using _db = b.f.db;
    expect((await b.claim("issue:forged-extra")).status).toBe(200);
    setSystemTime(time + leaseMs / 2 + 1);
    expect((await b.renew("issue:forged-extra", 1)).status).toBe(200);
    const stored = b.f.db
      .query<{ sequence: number; body: string }, []>(
        "SELECT sequence, body FROM cloud_v3_commits ORDER BY sequence",
      )
      .all();
    expect(stored).toHaveLength(2);
    const sequence = stored[1]!.sequence;
    const frame = JSON.parse(stored[1]!.body) as Record<string, unknown>;
    const outcome = frame.outcome as Record<string, unknown>;
    const fingerprint = JSON.parse(String(outcome.fingerprint)) as Record<
      string,
      unknown
    >;
    outcome.fingerprint = canonicalJson({ ...fingerprint, extra: 1 });
    const nextBody = canonicalJson(frame);
    const rootBody = b.f.db
      .query<{ body: string }, []>("SELECT body FROM cloud_v3_root")
      .get()!.body;
    const incarnation = (JSON.parse(rootBody) as { incarnation: string })
      .incarnation;
    b.f.db.run("UPDATE cloud_v3_commits SET body=?, mac=? WHERE sequence=?", [
      nextBody,
      signRow(b.f.seal(), incarnation, sequence, nextBody),
      sequence,
    ]);
    b.restart();
    const read = await b.holder("issue:forged-extra");
    expect([read.status, codeOf(read)]).toEqual([503, "UNAVAILABLE"]);
  },
  timeout,
);

test(
  "a token lease frame re-signed with a changed scope is unavailable after restart",
  async () => {
    const b = await open("v3");
    using _db = b.f.db;
    expect((await b.claim("issue:forged-scope")).status).toBe(200);
    setSystemTime(time + leaseMs / 2 + 1);
    expect((await b.renew("issue:forged-scope", 1)).status).toBe(200);
    const stored = b.f.db
      .query<{ sequence: number; body: string }, []>(
        "SELECT sequence, body FROM cloud_v3_commits ORDER BY sequence",
      )
      .all();
    expect(stored).toHaveLength(2);
    const sequence = stored[1]!.sequence;
    const frame = JSON.parse(stored[1]!.body) as Record<string, unknown>;
    const outcome = frame.outcome as Record<string, unknown>;
    const fingerprint = JSON.parse(String(outcome.fingerprint)) as Record<
      string,
      unknown
    >;
    const scope = fingerprint.scope as Record<string, unknown>;
    outcome.fingerprint = canonicalJson({
      ...fingerprint,
      scope: { ...scope, principal: `sha256:${"1".repeat(64)}` },
    });
    const nextBody = canonicalJson(frame);
    const rootBody = b.f.db
      .query<{ body: string }, []>("SELECT body FROM cloud_v3_root")
      .get()!.body;
    const incarnation = (JSON.parse(rootBody) as { incarnation: string })
      .incarnation;
    b.f.db.run("UPDATE cloud_v3_commits SET body=?, mac=? WHERE sequence=?", [
      nextBody,
      signRow(b.f.seal(), incarnation, sequence, nextBody),
      sequence,
    ]);
    b.restart();
    const read = await b.holder("issue:forged-scope");
    expect([read.status, codeOf(read)]).toEqual([503, "UNAVAILABLE"]);
  },
  timeout,
);

test(
  "a token lease frame re-signed with a changed subject is unavailable after restart",
  async () => {
    const b = await open("v3");
    using _db = b.f.db;
    expect((await b.claim("issue:forged-subject")).status).toBe(200);
    setSystemTime(time + leaseMs / 2 + 1);
    expect((await b.renew("issue:forged-subject", 1)).status).toBe(200);
    const stored = b.f.db
      .query<{ sequence: number; body: string }, []>(
        "SELECT sequence, body FROM cloud_v3_commits ORDER BY sequence",
      )
      .all();
    expect(stored).toHaveLength(2);
    const sequence = stored[1]!.sequence;
    const frame = JSON.parse(stored[1]!.body) as Record<string, unknown>;
    const outcome = frame.outcome as Record<string, unknown>;
    const fingerprint = JSON.parse(String(outcome.fingerprint)) as Record<
      string,
      unknown
    >;
    outcome.fingerprint = canonicalJson({
      ...fingerprint,
      subject: "issue:forged-other",
    });
    const nextBody = canonicalJson(frame);
    const rootBody = b.f.db
      .query<{ body: string }, []>("SELECT body FROM cloud_v3_root")
      .get()!.body;
    const incarnation = (JSON.parse(rootBody) as { incarnation: string })
      .incarnation;
    b.f.db.run("UPDATE cloud_v3_commits SET body=?, mac=? WHERE sequence=?", [
      nextBody,
      signRow(b.f.seal(), incarnation, sequence, nextBody),
      sequence,
    ]);
    b.restart();
    const read = await b.holder("issue:forged-subject");
    expect([read.status, codeOf(read)]).toEqual([503, "UNAVAILABLE"]);
  },
  timeout,
);

test(
  "typed claim and raw renew share the lease with v2 semantics",
  async () => {
    const { v2, v3 } = await both();
    using _a = v2.f.db;
    using _b = v3.f.db;
    for (const b of [v2, v3]) {
      const created = await b.f.send(
        "command",
        {
          op: "issue.create",
          requestId: "mix-create-1",
          input: { title: "Mix one" },
          context: { actor },
        },
        bearer(b.token),
      );
      expect(created.status).toBe(200);
      const typed = await b.f.send(
        "command",
        {
          op: "issue.claim",
          requestId: "mix-claim-1",
          input: { id: "forge-1", ttlSeconds: 60 },
          context: { actor, session: { id: "fixture" } },
        },
        bearer(b.token),
      );
      expect(typed.status).toBe(200);
      const renewed = await b.renew("issue:work-1", 1);
      expect(renewed.status).toBe(200);
      expect(
        (renewed.body as { value: { generation: number } }).value.generation,
      ).toBe(1);
    }
    expect(await v3.holder("issue:work-1")).toEqual(
      await v2.holder("issue:work-1"),
    );
    for (const b of [v2, v3]) {
      const created = await b.f.send(
        "command",
        {
          op: "issue.create",
          requestId: "mix-create-2",
          input: { title: "Mix two" },
          context: { actor },
        },
        bearer(b.token),
      );
      expect(created.status).toBe(200);
      expect((await b.claim("issue:work-2")).status).toBe(200);
      const other = await issue(b.f, "laptop", "second");
      const typed = await b.f.send(
        "command",
        {
          op: "issue.claim",
          requestId: "mix-claim-2",
          input: { id: "forge-2", ttlSeconds: 60 },
          context: { actor, session: { id: "second" } },
        },
        bearer(other),
      );
      expect([typed.status, codeOf(typed)]).toEqual([409, "LEASE_HELD"]);
    }
    expect(await v3.holder("issue:work-2")).toEqual(
      await v2.holder("issue:work-2"),
    );
  },
  timeout,
);

for (const kind of ["v2", "v3"] as const) {
  test(
    `${kind} revoke keeps only leases covered through expiry`,
    async () => {
      const b = await open(kind);
      using _db = b.f.db;
      await issue(b.f, "laptop", "fixture", leaseMs);
      expect((await b.claim("issue:equal")).status).toBe(200);
      expect(
        (await b.claim("issue:long", b.token, { ttlMs: leaseMs + 1 })).status,
      ).toBe(200);
      expect((await b.f.send("revoke", { id: b.token.id })).body).toMatchObject(
        { value: { released: ["issue:long"] } },
      );
    },
    timeout,
  );

  for (const typed of [false, true])
    test(
      `${kind} replay respects token expiry after sibling renewal (typed ${typed})`,
      async () => {
        const b = await open(kind);
        using _db = b.f.db;
        const short = await issue(b.f, "laptop", "fixture", leaseMs);
        const subject = "issue:work-1";
        if (typed)
          expect(
            (
              await b.raw("command", {
                op: "issue.create",
                requestId: "create",
                input: { title: "Fixture" },
                context: { actor },
              })
            ).status,
          ).toBe(200);
        const claim = () =>
          typed
            ? b.raw(
                "command",
                {
                  op: "issue.claim",
                  requestId: "claim",
                  input: { id: "forge-1", ttlSeconds: 20 },
                  context: { actor, session: { id: "fixture" } },
                },
                short,
              )
            : b.claim(subject, short, { ttlMs: 20_000 });
        expect((await claim()).status).toBe(200);
        const renew = () =>
          typed
            ? b.raw(
                "command",
                {
                  op: "issue.renew",
                  requestId: "renew-short",
                  input: { id: "forge-1", ttlSeconds: 60 },
                  context: {
                    actor,
                    session: { id: "fixture" },
                    leaseGeneration: 1,
                  },
                },
                short,
              )
            : b.renew(subject, 1, short, { requestId: "short-renew" });
        expect((await renew()).status).toBe(200);
        expect((await claim()).status).toBe(200);
        expect((await renew()).status).toBe(200);
        expect(
          (await b.renew(subject, 1, b.token, { ttlMs: 3 * leaseMs })).status,
        ).toBe(200);
        expect(codeOf(await claim())).toBe("INPUT_INVALID");
        expect(codeOf(await renew())).toBe("INPUT_INVALID");
      },
      timeout,
    );
}
