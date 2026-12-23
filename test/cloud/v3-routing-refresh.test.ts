import { timingSafeEqual } from "node:crypto";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { createWorker } from "../../cloud/src/worker.ts";
import {
  HOSTED_ROUTING_INPUT_VERSION,
  routingInputKey,
} from "../../cloud/src/hosted-routing.ts";
import { createSqliteHostedRoutingStore } from "../../cloud/src/hosted-routing-store.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { guardFixture, noWrites, probe } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 30_000;
const time = Date.parse("2026-11-20T12:00:00.000Z");
const ORG = "org_fixture";
const USER = "sam";
const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };

const directory = (bound: boolean) => ({
  idFromName: (name: string) => name,
  get: () => ({
    fetch: (request: Request) =>
      Promise.resolve(
        Response.json({
          ok: true,
          value: {
            active: true,
            orgId:
              new URL(request.url).pathname === "/org" && bound ? ORG : null,
          },
        }),
      ),
  }),
});
const routingEnv = (bound = true) => ({ ...env, DIRECTORY: directory(bound) });

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Fixture = ReturnType<typeof guardFixture>;
type Reply = Awaited<ReturnType<Fixture["send"]>>;
const value = <T>(reply: Reply): T => (reply.body as { value: T }).value;
const errorOf = (reply: Reply) =>
  (reply.body as { error: { code: string; message: string } }).error;

const input = (over: Record<string, unknown> = {}) => ({
  schemaVersion: HOSTED_ROUTING_INPUT_VERSION,
  revision: 1,
  tenant: ORG,
  project: "a",
  scope: {
    user: USER,
    zoneOrOrg: ORG,
    project: "a",
    placements: {
      base: { provider: "claude", model: "alpha", zoneOrOrg: ORG },
    },
    restrictions: { user: {}, zoneOrOrg: {}, project: {} },
  },
  policy: {
    schemaVersion: "forge.routing-policy/2",
    providers: {},
    targets: { base: { provider: "claude", model: "alpha" } },
    roles: { build: { target: "base" } },
  },
  expiresAt: "2026-11-21T12:00:00.000Z",
  updatedAt: "2026-11-20T12:00:00.000Z",
  ...over,
});

async function provision(f: Fixture) {
  expect((await f.send(probe, {})).status).toBe(200);
}

const refresh = (f: Fixture, query = `user=${USER}`, body: unknown = input()) =>
  f.send(`routing/refresh?${query}`, body);

const epoch = (f: Fixture) =>
  (
    JSON.parse(
      f.db.query<{ body: string }, []>("SELECT body FROM cloud_v3_root").get()!
        .body,
    ) as { restoreEpoch: string }
  ).restoreEpoch;
const stored = (f: Fixture) =>
  createSqliteHostedRoutingStore(writableStore(f.storage), epoch(f)).get(
    routingInputKey(ORG, "a", USER),
  );
const routingTable = (f: Fixture) =>
  f.db.query(
    "SELECT name FROM sqlite_schema WHERE name='cloud_hosted_routing'",
  );

test(
  "an admin refresh is stored and is still readable after the object restarts",
  async () => {
    const f = guardFixture(routingEnv());
    using _db = f.db;
    await provision(f);
    const reply = await refresh(f);
    expect(reply).toEqual({
      status: 200,
      body: {
        ok: true,
        value: { revision: 1, expiresAt: "2026-11-21T12:00:00.000Z" },
      },
    });
    expect(stored(f)).toMatchObject({ revision: 1, tenant: ORG });
    f.restart();
    expect(stored(f)).toMatchObject({ revision: 1, tenant: ORG });
    const after = await refresh(f, `user=${USER}`, input({ revision: 2 }));
    expect(after.status).toBe(200);
    expect(stored(f)).toMatchObject({ revision: 2 });
  },
  timeout,
);

test(
  "no token, a wrong token, a member and a member admin are refused before the object runs",
  async () => {
    const f = guardFixture(routingEnv());
    using _db = f.db;
    await provision(f);
    const issued = await f.send("devices", {
      device: "laptop",
      session: "fixture",
      ttlMs: 3_600_000,
    });
    expect(issued.status).toBe(200);
    const member = value<{ token: string }>(issued).token;
    const memberAdmin = `fct_${"1".repeat(16)}.${"B".repeat(43)}`;
    let calls = 0;
    const worker = createWorker();
    const bindings = {
      ADMIN_TOKEN: "fixture-admin",
      FORGE_CLOUD_PROJECT: "a",
      PROJECTS: {
        idFromName: (name: string) => name,
        get: () => ({
          fetch: (request: Request) => {
            calls += 1;
            return f.fetch(request);
          },
        }),
      },
    };
    const send = (authorization?: string) =>
      worker.fetch(
        new Request(
          `https://fixture.example/p/a/routing/refresh?user=${USER}`,
          {
            method: "POST",
            headers: authorization === undefined ? {} : { authorization },
            body: JSON.stringify(input()),
          },
        ),
        bindings,
      );
    expect((await send()).status).toBe(401);
    expect((await send("Bearer wrong-admin")).status).toBe(401);
    expect((await send(`Bearer ${member}`)).status).toBe(401);
    expect((await send(`Bearer ${memberAdmin}`)).status).toBe(401);
    expect(calls).toBe(0);
    expect(routingTable(f).all()).toEqual([]);
    expect((await send("Bearer fixture-admin")).status).toBe(200);
    expect(calls).toBe(1);
  },
  timeout,
);

test(
  "another tenant, project or body user is refused, and a missing, empty or repeated user is refused",
  async () => {
    const f = guardFixture(routingEnv());
    using _db = f.db;
    await provision(f);
    const cases: [string, unknown, number, string][] = [
      [`user=${USER}`, input({ tenant: "other" }), 403, "SCOPE_MISMATCH"],
      [`user=${USER}`, input({ project: "other" }), 403, "SCOPE_MISMATCH"],
      [
        `user=${USER}`,
        input({ scope: { ...input().scope, user: "mallory" } }),
        403,
        "SCOPE_MISMATCH",
      ],
      ["", input(), 400, "INPUT_INVALID"],
      ["user=", input(), 400, "INPUT_INVALID"],
      [`user=${USER}&user=jo`, input(), 400, "INPUT_INVALID"],
    ];
    for (const [query, body, status, code] of cases) {
      const effects = f.observeEffects();
      const reply = await refresh(f, query, body);
      expect(reply.status).toBe(status);
      expect(errorOf(reply).code).toBe(code);
      expect(effects()).toEqual(noWrites);
    }
    expect(routingTable(f).all()).toEqual([]);
  },
  timeout,
);

test(
  "an expired input is refused and an equal or older revision cannot replace a newer one",
  async () => {
    const f = guardFixture(routingEnv());
    using _db = f.db;
    await provision(f);
    const expired = await refresh(
      f,
      `user=${USER}`,
      input({ expiresAt: "2026-11-19T12:00:00.000Z" }),
    );
    expect(expired.status).toBe(400);
    expect(errorOf(expired).code).toBe("EXPIRED_INPUT");
    expect((await refresh(f)).status).toBe(200);
    for (const revision of [1, 0]) {
      const stale = await refresh(f, `user=${USER}`, input({ revision }));
      expect(stale.status).toBe(400);
      expect(errorOf(stale).code).toBe("INVALID_INPUT");
    }
    expect(stored(f)).toMatchObject({ revision: 1 });
    expect(
      (await refresh(f, `user=${USER}`, input({ revision: 2 }))).status,
    ).toBe(200);
  },
  timeout,
);

test(
  "a project without a v3 root or organization is refused, writes no routing table and can still be provisioned",
  async () => {
    const rootless = guardFixture(routingEnv());
    using _rootless = rootless.db;
    const effects = rootless.observeEffects();
    const refused = await refresh(rootless);
    expect(refused.status).toBe(409);
    expect(errorOf(refused).code).toBe("INPUT_CONFLICT");
    expect(effects()).toEqual(noWrites);
    expect(routingTable(rootless).all()).toEqual([]);
    await provision(rootless);
    expect((await refresh(rootless)).status).toBe(200);
    const orgless = guardFixture(routingEnv(false));
    using _orgless = orgless.db;
    await provision(orgless);
    const refusedOrg = await refresh(orgless);
    expect(refusedOrg.status).toBe(409);
    expect(errorOf(refusedOrg).code).toBe("INPUT_CONFLICT");
    expect(routingTable(orgless).all()).toEqual([]);
  },
  timeout,
);

test(
  "an oversized body is refused and no reply contains policy, quota or account ids",
  async () => {
    const f = guardFixture(routingEnv());
    using _db = f.db;
    await provision(f);
    const effects = f.observeEffects();
    const big = await f.send(`routing/refresh?user=${USER}`, {
      ...input(),
      policy: { ...input().policy, pad: "x".repeat(70_000) },
    });
    expect(big.status).toBe(400);
    expect(errorOf(big).code).toBe("INPUT_INVALID");
    expect(effects()).toEqual(noWrites);
    const replies = [big, await refresh(f)];
    for (const reply of replies) {
      const artifact = JSON.stringify(reply.body);
      for (const secret of ["alpha", ORG, USER])
        expect(artifact).not.toContain(secret);
    }
    const reply = replies[1]!;
    expect(Object.keys(value<Record<string, unknown>>(reply)).sort()).toEqual([
      "expiresAt",
      "revision",
    ]);
  },
  timeout,
);
