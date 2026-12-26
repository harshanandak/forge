import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { writableStore } from "../../cloud/src/store.ts";
import { sha256, tokenParts } from "../../cloud/src/tokens.ts";
import {
  authorizeV3Token,
  issueV3Token,
  revokeV3TokensByApprover,
  tokenInventory,
} from "../../cloud/src/v3-tokens.ts";
import { readV3Value } from "../../cloud/src/v3-store.ts";
import { canonicalJson } from "../../src/core/config/pointer.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import type { LeaseRecord } from "../../src/generated/types.ts";
import { guardFixture, probe, recovered } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 30_000;
const time = Date.parse("2026-11-20T12:00:00.000Z");
const hour = 3_600_000;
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
const approverA = "a".repeat(64);
const approverB = "b".repeat(64);
const leaseSubject = (n: number) => `issue:work-${n}`;
const create = {
  op: "issue.create",
  requestId: "create",
  input: { title: "Before" },
  context: { actor: { kind: "agent", id: "fixture" } },
};
const claim = {
  op: "issue.claim",
  requestId: "claim",
  input: { id: "forge-1", ttlSeconds: 60 },
  context: {
    actor: { kind: "agent", id: "fixture" },
    session: { id: "fixture" },
  },
};
const createFor = (n: number) => ({ ...create, requestId: `create-${n}` });
const claimFor = (n: number) => ({
  ...claim,
  requestId: `claim-${n}`,
  input: { ...claim.input, id: `forge-${n}` },
});

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Fixture = ReturnType<typeof guardFixture>;
interface Issued {
  id: string;
  token: string;
  parts: { id: string; hash: string };
}

const store = (f: Fixture) => writableStore(f.storage);
const bearer = (t: Issued) => ({ authorization: `Bearer ${t.token}` });
const provision = async (f: Fixture) =>
  expect((await f.send(probe, {})).status).toBe(200);
const refusal = (run: () => unknown): string => {
  try {
    run();
    return "ok";
  } catch (error) {
    return error instanceof ForgeFailure ? error.error.code : String(error);
  }
};
const refusalAsync = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
    return "ok";
  } catch (error) {
    return error instanceof ForgeFailure ? error.error.code : String(error);
  }
};

async function issue(
  f: Fixture,
  approver: string | null,
  device = "laptop",
  session = "run-1",
  ttlMs = hour,
): Promise<Issued> {
  const value = await issueV3Token(
    store(f),
    f.seal(),
    { device, session, agent: null, harness: null, ttlMs },
    time,
    approver,
  );
  const { id, token } = value;
  if (typeof id !== "string" || typeof token !== "string")
    throw new Error("issue did not return a token");
  return { id, token, parts: await tokenParts(token) };
}

const check = (f: Fixture, t: Issued) =>
  authorizeV3Token(store(f), f.seal(), t.parts, time);
const checked = (f: Fixture, t: Issued) => refusal(() => check(f, t));
const revoke = (f: Fixture, approver: string) => {
  const db = store(f);
  return revokeV3TokensByApprover(db, f.seal(), approver, time, () =>
    recovered(db, f.seal()),
  );
};
const lease = (f: Fixture, n: number) => {
  const db = store(f);
  return readV3Value(db, recovered(db, f.seal()), "lease", leaseSubject(n));
};

function v3test(name: string, run: (f: Fixture) => Promise<void> | void) {
  test(
    name,
    async () => {
      const f = guardFixture(env);
      using _db = f.db;
      await provision(f);
      await run(f);
    },
    timeout,
  );
}

v3test(
  "revoke by approver refuses every token that approver issued and spares other rows",
  async (f) => {
    const first = await issue(f, approverA);
    const second = await issue(f, approverA, "tablet", "run-2");
    const other = await issue(f, approverB, "other", "run-3");
    const open = await issue(f, null, "open", "run-4");
    expect(
      tokenInventory(store(f), f.seal()).find(
        ({ fields }) => fields.id === first.id,
      )?.fields.approver,
    ).toBe(approverA);
    expect(revoke(f, approverA)).toEqual([first.id, second.id].sort());
    expect(checked(f, first)).toBe("AUTH_REVOKED");
    expect(checked(f, second)).toBe("AUTH_REVOKED");
    expect(checked(f, other)).toBe("ok");
    expect(checked(f, open)).toBe("ok");
  },
);

v3test("revoke by approver releases the revoked devices' leases", async (f) => {
  const first = await issue(f, approverA, "laptop", "fixture");
  const sibling = await issue(f, approverA, "laptop", "fixture");
  const second = await issue(f, approverA, "tablet", "fixture");
  for (const [n, t] of [
    [1, first],
    [2, second],
  ] as const) {
    expect((await f.send("command", createFor(n), bearer(t))).status).toBe(200);
    expect((await f.send("command", claimFor(n), bearer(t))).status).toBe(200);
    expect(lease(f, n)?.releasedAt).toBeUndefined();
  }
  expect(revoke(f, approverA)).toEqual(
    [first.id, sibling.id, second.id].sort(),
  );
  expect((lease(f, 1) as LeaseRecord).releasedAt).toBeDefined();
  expect((lease(f, 2) as LeaseRecord).releasedAt).toBeDefined();
});

v3test(
  "approver revoke skips the image when a sibling covers every target",
  async (f) => {
    const target = await issue(f, approverA);
    await issue(f, approverB);
    expect(
      revokeV3TokensByApprover(store(f), f.seal(), approverA, time, () => {
        throw new Error("unexpected image read");
      }),
    ).toEqual([target.id]);
  },
);

for (const order of ["ASC", "DESC"]) {
  v3test(
    `approver revoke uses the latest expiry in ${order} expiry order`,
    async (f) => {
      const long = await issue(f, approverA, "laptop", "fixture");
      const short = await issue(f, approverA, "laptop", "fixture", 15_000);
      await issue(f, approverB, "laptop", "fixture", 30_000);
      expect((await f.send("command", createFor(1), bearer(long))).status).toBe(
        200,
      );
      expect((await f.send("command", claimFor(1), bearer(long))).status).toBe(
        200,
      );
      const db = store(f);
      const all = db.all.bind(db);
      db.all = (sql, params) =>
        all(
          sql.replace(
            "ORDER BY cloud_v3_tokens.id",
            `ORDER BY expires_at ${order}`,
          ),
          params,
        );
      expect(
        tokenInventory(db, f.seal()).map(({ fields }) => fields.expiresAt),
      ).toEqual(
        (order === "ASC" ? [15_000, 30_000, hour] : [hour, 30_000, 15_000]).map(
          (ttl) => time + ttl,
        ),
      );
      expect(
        revokeV3TokensByApprover(db, f.seal(), approverA, time, () =>
          recovered(db, f.seal()),
        ),
      ).toEqual([long.id, short.id].sort());
      expect((lease(f, 1) as LeaseRecord).releasedAt).toBeDefined();
    },
  );
}

v3test("revoke by approver is idempotent", async (f) => {
  const first = await issue(f, approverA);
  const second = await issue(f, approverA, "tablet", "run-2");
  const ids = [first.id, second.id].sort();
  expect(revoke(f, approverA)).toEqual(ids);
  expect(revoke(f, approverA)).toEqual([]);
});

const legacyMac = (
  f: Fixture,
  row: {
    id: string;
    hash: string;
    device: string;
    session: string;
    agent: string | null;
    harness: string | null;
    expires_at: number;
    revoked_at: number | null;
  },
) => {
  const bytes = Buffer.from(String(f.env.V3_SEAL_KEY), "base64url");
  const signed = canonicalJson([
    "forge/v3/token/1",
    f.context.id!.toString(),
    row.id,
    row.hash,
    row.device,
    row.session,
    row.agent,
    row.harness,
    row.expires_at,
    row.revoked_at,
  ]);
  const tag = createHmac("sha256", bytes).update(signed).digest("hex");
  return `${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}.${tag}`;
};

v3test(
  "a row from before the approver column verifies as approver NULL and is never matched",
  async (f) => {
    const id = "0".repeat(16);
    const secret = "A".repeat(43);
    const row = {
      id,
      hash: await sha256(secret),
      device: "legacy",
      session: "run-0",
      agent: null,
      harness: null,
      expires_at: time + hour,
      revoked_at: null,
    };
    f.db.run(
      "CREATE TABLE cloud_v3_tokens (id TEXT PRIMARY KEY, hash TEXT NOT NULL, device TEXT NOT NULL, session TEXT NOT NULL, agent TEXT, harness TEXT, expires_at INTEGER NOT NULL, revoked_at INTEGER, mac TEXT NOT NULL) WITHOUT ROWID",
    );
    f.db.run("INSERT INTO cloud_v3_tokens VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [
      row.id,
      row.hash,
      row.device,
      row.session,
      row.agent,
      row.harness,
      row.expires_at,
      row.revoked_at,
      legacyMac(f, row),
    ]);
    const columns = () =>
      f.db
        .query<{ name: string }, []>(
          "SELECT name FROM pragma_table_info('cloud_v3_tokens')",
        )
        .all()
        .map(({ name }) => name);
    expect(columns()).not.toContain("approver");
    const t = {
      id,
      token: `fct_${id}.${secret}`,
      parts: { id, hash: row.hash },
    };
    expect(checked(f, t)).toBe("ok");
    expect(columns()).toContain("approver");
    expect(
      f.db
        .query<{ approver: string | null }, []>(
          "SELECT approver FROM cloud_v3_tokens",
        )
        .get()?.approver,
    ).toBeNull();
    expect(tokenInventory(store(f), f.seal())[0]?.fields.approver).toBeNull();
    expect(revoke(f, approverA)).toEqual([]);
    expect(checked(f, t)).toBe("ok");
  },
);

v3test("a tampered approver fails token verification", async (f) => {
  const t = await issue(f, approverA);
  f.db.run("UPDATE cloud_v3_tokens SET approver=? WHERE id=?", [
    approverB,
    t.id,
  ]);
  expect(checked(f, t)).toBe("UNAVAILABLE");
});

v3test("an invalid approver is refused at issue", async (f) => {
  const code = await refusalAsync(() =>
    issueV3Token(
      store(f),
      f.seal(),
      {
        device: "laptop",
        session: "run-1",
        agent: null,
        harness: null,
        ttlMs: hour,
      },
      time,
      "A".repeat(64),
    ),
  );
  expect(code).toBe("INPUT_INVALID");
  expect(
    f.db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name='cloud_v3_tokens'",
      )
      .all(),
  ).toEqual([]);
});
