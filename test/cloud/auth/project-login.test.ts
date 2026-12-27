import { transactionalKv } from "../../../cloud/conformance/storage.ts";
import { expect, mock, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createDeviceLogin } from "../../../cloud/src/auth/device-login.ts";
import {
  importLoginKey,
  LOGIN_MIGRATION,
  LOGIN_TTL_MS,
  loginStore,
} from "../../../cloud/src/auth/project-login.ts";
import { Project } from "../../../cloud/src/project.ts";
import { durableStore, type DurableStorage } from "../../../cloud/src/store.ts";
import { admittedProjects } from "../../../cloud/src/v3-selector.ts";
import { createWorker } from "../../../cloud/src/worker.ts";
import type { IdentityClaims } from "../../../src/ports/identity.ts";
import { testIdentityVerifier } from "../../contract/lib/identity-verifier.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: crypto.timingSafeEqual.bind(crypto),
  });
await mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
const { createConfiguredWorker } =
  await import("../../../cloud/src/adapters/workers-oauth/compose.ts");

const start = 1_800_000_000_000,
  day = 86_400_000;
const KEY = Buffer.alloc(32, 7).toString("base64url");
const vars: Record<string, string> = {
  FORGE_CLOUD_PROJECT: "p",
  DEVICE_LOGIN_HMAC_KEY: KEY,
  CLERK_ISSUER: "https://clerk.example",
  FORGE_OWNER_SUBJECT: "user_Owner1",
  CLERK_CLIENT_ID: "client",
  ADMIN_TOKEN: "admin-secret",
};
const challenge = /^[A-Za-z0-9_-]{43}$/;
interface Body {
  ok?: boolean;
  error?: string | { code: string };
  interval?: number;
  device_code: string;
  user_code: string;
  credential: string;
  project?: string;
  value?: unknown;
}
type Row = Record<string, unknown>;
interface Credential {
  id: string;
  token: string;
}
const err = (result: { body: Body }) =>
  typeof result.body.error === "object"
    ? result.body.error.code
    : result.body.error;
const credentialOf = (result: { body: Body }) =>
  JSON.parse(result.body.credential) as Credential;
type Fetcher = { fetch: (request: Request, env: never) => Promise<Response> };

function fixture(
  env: Record<string, string> = vars,
  before = (_sql: string) => {},
) {
  let t = start;
  spyOn(Date, "now").mockImplementation(() => t);
  const db = new Database(":memory:"),
    values = new Map<string, unknown>();
  const storage: DurableStorage = {
    sql: {
      exec: (sql, ...bindings) => {
        before(sql);
        const rows = db
          .query(sql)
          .all(
            ...bindings.map((value) =>
              value instanceof ArrayBuffer ? new Uint8Array(value) : value,
            ),
          ) as Record<string, unknown>[];
        return { toArray: () => rows };
      },
    },
    ...transactionalKv(values, (body) => db.transaction(body)()),
    get: (key) => Promise.resolve(values.get(key)),
    delete: (key) => Promise.resolve(values.delete(key)),
  };
  const project = new Project({ storage }, env);
  const reached: unknown[] = [];
  const bindings = {
    ...env,
    PROJECTS: {
      idFromName: (name: string) => name,
      get: (id: unknown) => {
        reached.push(id);
        return project;
      },
    },
  };
  const rows = (sql: string) => db.query(sql).all() as Row[];
  async function send(
    route: string,
    input?: unknown,
    headers: Record<string, string> = { "CF-Connecting-IP": "203.0.113.1" },
    worker: Fetcher = createWorker(),
    name = "p",
  ) {
    const response = await worker.fetch(
      new Request(`https://w.example/p/${name}/${route}`, {
        method: input === undefined ? "GET" : "POST",
        headers,
        ...(input === undefined ? {} : { body: JSON.stringify(input) }),
      }),
      bindings as never,
    );
    const text = await response.text();
    return {
      status: response.status,
      cache: response.headers.get("cache-control"),
      text,
      body: (text.startsWith("{") ? JSON.parse(text) : {}) as Body,
    };
  }
  const admin = { authorization: `Bearer ${env.ADMIN_TOKEN}` };
  const provision = async () =>
    (await send("devices", { device: "seed", ttlMs: day }, admin)).body
      .value as Credential;
  async function approve(
    userCode: string,
    claims: Partial<IdentityClaims> = {},
  ) {
    const c = {
      issuer: env.CLERK_ISSUER!,
      subject: env.FORGE_OWNER_SUBJECT!,
      audience: env.CLERK_CLIENT_ID!,
      expiresAt: t + 3_600_000,
      authenticatedAt: t - 1_000,
      ...claims,
    };
    const verified = await testIdentityVerifier(new Map([["proof", c]])).verify(
      "proof",
      c.audience,
      t,
    );
    if (!verified.ok) throw new Error("Fixture identity refused");
    const engine = createDeviceLogin({
      store: loginStore(durableStore(storage)),
      project: env.FORGE_CLOUD_PROJECT!,
      userCodeKey: await importLoginKey(KEY),
      now: () => t,
      random: (n) => crypto.getRandomValues(new Uint8Array(n)),
      issue: () => Promise.resolve("unused"),
    });
    return engine.approve(userCode, verified.identity);
  }
  return {
    project,
    send,
    rows,
    reached,
    provision,
    approve,
    admin,
    begin: (device = "laptop-1", ip = "203.0.113.1") =>
      send("loginstart", { device }, { "CF-Connecting-IP": ip }),
    poll: (device_code: string) => send("loginpoll", { device_code }),
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
    tokens: () =>
      Number(rows("SELECT COUNT(*) AS n FROM domain_cloud_tokens")[0]!.n),
  };
}

test("loginstart returns a challenge and stores only hashes", async () => {
  const f = fixture();
  await f.provision();
  const { status, cache, body, text } = await f.begin();
  expect([status, cache]).toEqual([200, "no-store"]);
  expect(body).toMatchObject({
    ok: true,
    expires_in: 900,
    interval: 5,
    verification_uri: "/device",
    project: "p",
    device: "laptop-1",
  });
  expect(body.device_code).toMatch(challenge);
  const stored = String(
    f.rows("SELECT state FROM domain_cloud_login")[0]!.state,
  );
  expect(
    (JSON.parse(stored) as { challenges: unknown[] }).challenges,
  ).toHaveLength(1);
  for (const raw of [body.device_code, body.user_code])
    expect(stored).not.toContain(raw);
  expect(text).not.toContain("fct_");
  expect(f.tokens()).toBe(1);
}, 30_000);

test("pending, early and expired polls return the engine errors", async () => {
  const f = fixture();
  await f.provision();
  const { body } = await f.send(
    "loginstart",
    { device: "laptop-1", session: "codex:expired" },
    { "CF-Connecting-IP": "203.0.113.1" },
  );
  const pending = await f.poll(body.device_code);
  expect<unknown>([pending.status, pending.body]).toEqual([
    400,
    { ok: false, error: "authorization_pending" },
  ]);
  const early = await f.poll(body.device_code);
  expect<unknown>([early.status, early.body]).toEqual([
    400,
    { ok: false, error: "slow_down", interval: 10 },
  ]);
  f.advance(901_000);
  const late = await f.poll(body.device_code);
  expect([late.status, err(late)]).toEqual([400, "expired_token"]);
  expect(err(await f.poll("short"))).toBe("invalid_grant");
  expect(f.tokens()).toBe(1);
}, 30_000);

test("an approved challenge yields one 30 day credential and never a second", async () => {
  const f = fixture();
  const logs = [spyOn(console, "log"), spyOn(console, "error")];
  const seed = await f.provision();
  const { body } = await f.begin();
  expect((await f.approve(body.user_code)).ok).toBe(true);
  const [one, two] = await Promise.all([
    f.poll(body.device_code),
    f.poll(body.device_code),
  ]);
  expect([one.body.ok, two.body.ok].sort()).toEqual([false, true]);
  const won = one.body.ok ? one : two;
  expect([won.status, won.cache]).toEqual([200, "no-store"]);
  const credential = credentialOf(won);
  expect(credential).toMatchObject({
    format: "forge/device-credential/1",
    device: "laptop-1",
    expiresAt: new Date(start + LOGIN_TTL_MS).toISOString(),
  });
  expect(credential.token).toMatch(/^fct_[0-9a-f]{16}\./);
  const row = f.rows(
    `SELECT * FROM domain_cloud_tokens WHERE id='${credential.id}'`,
  )[0]!;
  expect([row.expires_at, row.device, row.session]).toEqual([
    start + LOGIN_TTL_MS,
    "laptop-1",
    null,
  ]);
  expect(LOGIN_TTL_MS).toBe(2_592_000_000);
  const replay = await f.poll(body.device_code);
  expect([replay.status, err(replay)]).toEqual([400, "invalid_grant"]);
  expect(f.tokens()).toBe(2);
  const held = await f.send("holder?subject=x", undefined, {
    authorization: `Bearer ${credential.token}`,
  });
  expect([held.status, held.body.value]).toEqual([200, null]);
  const seen = JSON.stringify(logs.flatMap((spy) => spy.mock.calls));
  for (const secret of [
    body.device_code,
    body.user_code,
    credential.token,
    seed.token,
  ])
    expect(seen).not.toContain(secret);
}, 30_000);

test("a device-login token stores the exact approver digest", async () => {
  const f = fixture({
    ...vars,
    CLERK_ISSUER: "https://x.clerk.accounts.dev",
    FORGE_OWNER_SUBJECT: "user_abc",
  });
  await f.provision();
  const { body } = await f.begin();
  expect((await f.approve(body.user_code)).ok).toBe(true);
  const done = await f.poll(body.device_code);
  expect(done.body.ok).toBe(true);
  const credential = credentialOf(done);
  const row = f.rows(
    `SELECT approver FROM domain_cloud_tokens WHERE id='${credential.id}'`,
  )[0];
  expect(row).toEqual({
    approver:
      "7e655a8c2d88d4f8191aa7b0a49418aacb045808421aff4e43960ca8b1103ef3",
  });
}, 30_000);

test("an approval that is not the owner's mints nothing", async () => {
  const f = fixture();
  await f.provision();
  // Each case advances the clock, so the short expiry is taken from the clock at the moment it is used.
  const variants: ((now: number) => Partial<IdentityClaims>)[] = [
    () => ({ subject: "user_Other" }),
    () => ({ issuer: "https://other.example" }),
    () => ({ audience: "other-client" }),
    (now) => ({ expiresAt: now + 1_000 }),
  ];
  for (const variant of variants) {
    const { body } = await f.begin();
    expect((await f.approve(body.user_code, variant(f.now()))).ok).toBe(true);
    f.advance(2_000);
    const result = await f.poll(body.device_code);
    expect<unknown>([result.status, result.body]).toEqual([
      500,
      { ok: false, error: "issuance_failed" },
    ]);
  }
  expect(f.tokens()).toBe(1);
}, 30_000);

test.each(["start", "poll"] as const)(
  "login %s preserves a classified storage outage",
  async (route) => {
    let armed = false,
      loginWrites = 0;
    const f = fixture(vars, (sql) => {
      if (!armed) return;
      const fault =
        route === "start"
          ? sql.startsWith("INSERT INTO domain_cloud_login ") &&
            ++loginWrites === 2
          : sql.startsWith("INSERT INTO domain_cloud_tokens ");
      if (fault)
        throw Object.assign(new Error("private storage detail"), {
          retryable: true,
        });
    });
    await f.provision();
    const login = route === "poll" ? (await f.begin()).body : undefined;
    if (login) expect((await f.approve(login.user_code)).ok).toBe(true);
    armed = true;
    const reply = login ? await f.poll(login.device_code) : await f.begin();
    expect(reply.status).toBe(503);
    expect(reply.body).toMatchObject({
      ok: false,
      error: { code: "UNAVAILABLE", retry: "reconcile_first" },
    });
    expect(reply.text).toContain("Start a new login");
    expect(reply.text).not.toContain("private storage detail");
    expect(f.tokens()).toBe(1);
  },
  30_000,
);

test("a full pending store refuses a new start with capacity_exceeded", async () => {
  const f = fixture();
  await f.provision();
  const record = (n: number) => ({
    deviceHash: `d${n}`,
    userHash: `u${n}`,
    deviceInfo: { label: "x" },
    expiresAt: start + 900_000,
    interval: 5,
    nextPoll: start,
    status: "pending",
  });
  const state = JSON.stringify({
    challenges: Array.from({ length: 1_024 }, (_, n) => record(n)),
    attempts: {},
  });
  f.rows(
    `INSERT INTO domain_cloud_login (id, state) VALUES (1, '${state}') ON CONFLICT(id) DO UPDATE SET state=excluded.state`,
  );
  const full = await f.begin();
  expect<unknown>([full.status, full.body]).toEqual([
    429,
    { ok: false, error: "capacity_exceeded" },
  ]);
  const stored = JSON.parse(
    String(f.rows("SELECT state FROM domain_cloud_login")[0]!.state),
  ) as { challenges: unknown[] };
  expect(stored.challenges).toHaveLength(1_024);
}, 30_000);

test("starts are limited per address and per project in a 60 second window", async () => {
  const f = fixture();
  await f.provision();
  for (let n = 0; n < 5; n++) expect((await f.begin()).status).toBe(200);
  const sixth = await f.begin();
  expect([sixth.status, err(sixth)]).toEqual([429, "rate_limited"]);
  expect((await f.begin("laptop-1", "203.0.113.2")).status).toBe(200);
  f.advance(60_000);
  expect((await f.begin()).status).toBe(200);
  const none = await f.send("loginstart", { device: "laptop-1" }, {});
  expect([none.status, none.body.ok]).toEqual([403, false]);
  for (let n = 10; n < 39; n++) await f.begin("laptop-1", `198.51.100.${n}`);
  const over = await f.begin("laptop-1", "198.51.100.99");
  expect([over.status, err(over)]).toEqual([429, "rate_limited"]);
}, 30_000);

test.each([
  ["unset", undefined],
  ["empty", ""],
] as const)(
  "a %s FORGE_V3_PROJECTS falls back to FORGE_CLOUD_PROJECT for loginstart",
  async (_kind, selector) => {
    const env = { ...vars };
    if (selector !== undefined) env.FORGE_V3_PROJECTS = selector;
    expect(admittedProjects(env)).toEqual(["p"]);
    const f = fixture(env);
    await f.provision();
    const started = await f.begin();
    expect([started.status, started.body.project, err(started)]).toEqual([
      200,
      "p",
      undefined,
    ]);
  },
  30_000,
);

test("another project name never reaches an object", async () => {
  const f = fixture();
  const headers = { "CF-Connecting-IP": "203.0.113.1" };
  const other = await f.send(
    "loginstart",
    { device: "laptop-1" },
    headers,
    createWorker(),
    "other",
  );
  expect([other.status, err(other)]).toEqual([403, "AUTH_FORBIDDEN"]);
  const unset = fixture({ ...vars, FORGE_CLOUD_PROJECT: "" });
  expect((await unset.begin()).status).toBe(403);
  expect([f.reached, unset.reached]).toEqual([[], []]);
}, 30_000);

test("a missing HMAC key refuses only the two login routes", async () => {
  const rest = { ...vars };
  delete rest.DEVICE_LOGIN_HMAC_KEY;
  const f = fixture(rest);
  const seed = await f.provision();
  for (const route of ["loginstart", "loginpoll"]) {
    const refused = await f.send(route, {
      device: "laptop-1",
      device_code: "x",
    });
    expect([refused.status, err(refused)]).toEqual([
      503,
      "AUTH_CONFIG_UNAVAILABLE",
    ]);
  }
  const held = await f.send("holder?subject=x", undefined, {
    authorization: `Bearer ${seed.token}`,
  });
  const status = await f.send("status", undefined, f.admin);
  expect([held.status, status.status, status.body.value]).toMatchObject([
    200,
    200,
    { initialized: true },
  ]);
}, 30_000);

test("a malformed HMAC key is a configuration refusal, not a server error", async () => {
  // 45 characters pass the shape check but are not valid base64.
  const f = fixture({ ...vars, DEVICE_LOGIN_HMAC_KEY: "A".repeat(45) });
  const seed = await f.provision();
  for (const route of ["loginstart", "loginpoll"]) {
    const refused = await f.send(route, {
      device: "laptop-1",
      device_code: "x",
    });
    expect([refused.status, err(refused)]).toEqual([
      503,
      "AUTH_CONFIG_UNAVAILABLE",
    ]);
  }
  // The object refuses it too if a request reaches it directly.
  const direct = await f.project.fetch(
    new Request("https://w.example/p/p/loginstart", {
      method: "POST",
      headers: { "CF-Connecting-IP": "203.0.113.1" },
      body: JSON.stringify({ device: "laptop-1" }),
    }),
  );
  const refusal = ((await direct.json()) as { error: object }).error;
  expect<unknown>([direct.status, refusal]).toMatchObject([
    503,
    { code: "AUTH_CONFIG_UNAVAILABLE", retry: "never" },
  ]);
  const held = await f.send("holder?subject=x", undefined, {
    authorization: `Bearer ${seed.token}`,
  });
  expect(held.status).toBe(200);
}, 30_000);

test("login is refused before any table exists, and a later restore works", async () => {
  const f = fixture();
  const refused = await f.begin();
  expect([refused.status, err(refused)]).toEqual([403, "AUTH_FORBIDDEN"]);
  expect(f.rows("SELECT name FROM sqlite_master")).toEqual([]);
  const dump = await f.send("dump", undefined, f.admin);
  const restore = await f.send("restore", dump.body.value, f.admin);
  expect(restore.status).toBe(200);
}, 30_000);

test("a dump after a login has no login data and no credential", async () => {
  const f = fixture();
  await f.provision();
  const before = await f.send("dump", undefined, f.admin);
  const { body } = await f.begin();
  await f.approve(body.user_code);
  const done = await f.poll(body.device_code);
  const after = await f.send("dump", undefined, f.admin);
  const tables = (r: { body: Body }) =>
    Object.keys((r.body.value as { tables: object }).tables);
  expect(tables(after)).toEqual(tables(before));
  const token = credentialOf(done).token;
  for (const secret of [
    "domain_cloud_login",
    "domain_cloud_tokens",
    body.device_code,
    token,
    credentialOf(done).id,
  ])
    expect(after.text).not.toContain(secret);
}, 30_000);

test("login input is validated and a bearer token does not divert it to OAuth", async () => {
  const f = fixture();
  await f.provision();
  const bad = await f.send("loginstart", { device: "a b" });
  expect([bad.status, err(bad)]).toEqual([400, "INPUT_INVALID"]);
  const big = await f.send("loginstart", { device: "x".repeat(9_000) });
  expect(big.status).toBe(400);
  const oauth = await f.send(
    "loginstart",
    { device: "laptop-1" },
    {
      authorization: "Bearer opaque-oauth-token",
      "CF-Connecting-IP": "203.0.113.1",
    },
    createConfiguredWorker(),
  );
  expect([oauth.status, oauth.body.ok]).toEqual([200, true]);
  expect((await f.send("loginapprove", { code: "x" })).status).toBe(401);
}, 30_000);

test("the login store writes the row only when the state changed", () => {
  const raw = new Database(":memory:");
  const writes: string[] = [];
  const storage: DurableStorage = {
    sql: {
      exec: (sql, ...bindings) => {
        if (
          /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql) &&
          /\bdomain_cloud_login\b/.test(sql)
        )
          writes.push(sql);
        return {
          toArray: () => raw.query(sql).all(...(bindings as never[])) as Row[],
        };
      },
    },
    transactionSync: (body) => raw.transaction(body)(),
    get: () => Promise.resolve(undefined),
    kv: { put() {} },
    put: () => Promise.resolve(),
    delete: () => Promise.resolve(false),
  };
  const db = durableStore(storage);
  db.exec(LOGIN_MIGRATION.statements[0]!);
  const store = loginStore(db);
  // No row and nothing to change: no row is created. A change is written once; the same state again is not.
  store.conditionalUpdate(() => "refused");
  expect(writes).toEqual([]);
  store.conditionalUpdate((state) => {
    state.attempts.x = { failed: 1, resetAt: 5 };
  });
  expect(writes).toHaveLength(1);
  store.conditionalUpdate(() => "refused");
  store.conditionalUpdate((state) => {
    state.attempts.x = { failed: 1, resetAt: 5 };
  });
  expect(writes).toHaveLength(1);
}, 30_000);

test("v2 poll refuses unkeyed approval edit in domain_cloud_login and mints no token", async () => {
  const f = fixture();
  await f.provision();
  const started = await f.send("loginstart", {
    device: "laptop",
    session: "s1",
  });
  expect(started.status).toBe(200);
  const beforeTokens = f.rows("SELECT id FROM domain_cloud_tokens").length;
  const row = f.rows("SELECT state FROM domain_cloud_login WHERE id=1")[0]!;
  const state = JSON.parse(String(row.state)) as {
    challenges: Record<string, unknown>[];
  };
  state.challenges[0]!.status = "approved";
  state.challenges[0]!.identity = {
    issuer: vars.CLERK_ISSUER,
    subject: vars.FORGE_OWNER_SUBJECT,
    audience: vars.CLERK_CLIENT_ID,
    expiresAt: start + day,
    authenticatedAt: start - 1_000,
  };
  f.rows(
    `UPDATE domain_cloud_login SET state='${JSON.stringify(state).replaceAll("'", "''")}' WHERE id=1`,
  );
  const polled = await f.send("loginpoll", {
    device_code: started.body.device_code,
  });
  expect({ ok: polled.body.ok, error: polled.body.error }).toEqual({
    ok: false,
    error: "access_denied",
  });
  expect(f.rows("SELECT id FROM domain_cloud_tokens")).toHaveLength(
    beforeTokens,
  );
}, 30_000);

test("v2 approve refuses deviceHash swap onto victim pending row and attacker poll mints no token", async () => {
  const f = fixture();
  await f.provision();
  const attacker = await f.send("loginstart", {
    device: "attacker",
    session: "s-a",
  });
  const victim = await f.send("loginstart", {
    device: "victim",
    session: "s-v",
  });
  expect(attacker.status).toBe(200);
  expect(victim.status).toBe(200);
  const beforeTokens = f.rows("SELECT id FROM domain_cloud_tokens").length;
  const row = f.rows("SELECT state FROM domain_cloud_login WHERE id=1")[0]!;
  const state = JSON.parse(String(row.state)) as {
    challenges: Record<string, unknown>[];
  };
  state.challenges[1]!.deviceHash = state.challenges[0]!.deviceHash;
  f.rows(
    `UPDATE domain_cloud_login SET state='${JSON.stringify(state).replaceAll("'", "''")}' WHERE id=1`,
  );
  expect(await f.approve(victim.body.user_code)).toEqual({
    ok: false,
    error: "invalid_user_code",
  });
  const polled = await f.send("loginpoll", {
    device_code: attacker.body.device_code,
  });
  expect({ ok: polled.body.ok, error: polled.body.error }).toEqual({
    ok: false,
    error: "authorization_pending",
  });
  expect(f.rows("SELECT id FROM domain_cloud_tokens")).toHaveLength(
    beforeTokens,
  );
}, 30_000);
