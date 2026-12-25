import { timingSafeEqual, createHash } from "node:crypto";
import { expect, test, setDefaultTimeout, spyOn } from "bun:test";
import { ADMIN_ROUTES } from "../../cloud/src/project.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { issueV3Token } from "../../cloud/src/v3-tokens.ts";
import { approverOf, wellFormed } from "../../cloud/src/tokens.ts";
import { guardFixture, newKey, probe } from "./v3-project.fixture.ts";

setDefaultTimeout(10000);
if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });
const issuer = "https://fixture.example";
const admin = "fixture-admin";
const create = { action: "create", source: "store-a", ttlMs: 60000 };
const fake = "fpt_" + "a".repeat(16) + "." + "b".repeat(43);
async function setup() {
  const env = {
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    CLERK_ISSUER: issuer,
    FORGE_OWNER_SUBJECT: "owner",
    ADMIN_TOKEN: admin,
    DIRECTORY: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: () =>
          Promise.resolve(
            Response.json({ ok: true, value: { active: true, role: "admin" } }),
          ),
      }),
    },
  };
  const f = guardFixture(env);
  expect((await f.send(probe, {})).status).toBe(200);
  const db = writableStore(f.storage);
  const device = async (subject: string | null) =>
    String(
      (
        await issueV3Token(
          db,
          f.seal(),
          {
            device: "fixture",
            session: "fixture",
            agent: null,
            harness: null,
            ttlMs: 600000,
          },
          Date.now(),
          subject && (await approverOf({ issuer, subject })),
        )
      ).token,
    );
  const owner = await device("owner");
  const call = (token: string, body?: unknown, route = "publisher") =>
    createWorker(undefined, undefined, true).fetch(
      f.request(route, body, token ? { authorization: "Bearer " + token } : {}),
      {
        ...env,
        PROJECTS: {
          idFromName: (name) => name,
          get: () => ({ fetch: f.fetch }),
        },
      },
    );
  const mint = async (action = "create") => {
    const response = await call(owner, { ...create, action });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    return ((await response.json()) as { value: { token: string } }).value
      .token;
  };
  return { f, db, call, device, owner, mint };
}
test("publisher never reaches device, MCP or admin routes", async () => {
  const { call, f } = await setup();
  using _db = f.db;
  for (const route of new Set([
    ...ADMIN_ROUTES,
    "commands",
    "state",
    "claim",
    "renew",
    "release",
    "holder",
    "sync",
    "publisher",
    "mcp",
  ]))
    expect((await call(fake, {}, route)).status, route).toBe(403);
  expect((await call(fake, {}, "inventory")).status).toBe(404);
  expect((await call(fake, {}, "apply")).status).toBe(401);
});
test("only configured owner mints on a restored project and admin only revokes", async () => {
  const { call, f, device, mint, owner } = await setup();
  using _db = f.db;
  const others = [await device("admin"), await device(null), admin, "", fake];
  f.restart(false);
  for (const token of others)
    for (const action of ["create", "rotate"])
      expect([401, 403]).toContain(
        (await call(token, { ...create, action })).status,
      );
  await mint();
  expect((await call(owner)).status).toBe(200);
  expect((await call(admin)).status).toBe(403);
  expect((await call(admin, { action: "revoke" })).status).toBe(200);
});
test("create conflict, rotate, expiry, scope and transactional revoke", async () => {
  const { call, f, db, owner, mint } = await setup();
  using _db = f.db;
  using log = spyOn(console, "log").mockImplementation(() => undefined);
  const token = await mint();
  expect(token).toMatch(/^fpt_[a-f0-9]{16}\.[\w-]{43}$/);
  expect(wellFormed(token)).toBe(false);
  const { authorize } = await import("../../cloud/src/v3-publisher.ts");
  const check = (
    key = token,
    project = "a",
    source = create.source,
    now = Date.now(),
  ) => authorize(db, f.seal(), project, source, key, now);
  const grant = check();
  expect(grant.generation).toBe(1);
  const conflict = await call(owner, create);
  expect(conflict.status).toBe(409);
  const status = await call(owner);
  expect(status.status).toBe(200);
  expect(status.headers.get("cache-control")).toBe("no-store");
  const hash = createHash("sha256").update(token).digest("hex");
  for (const text of [
    await status.clone().text(),
    await conflict.clone().text(),
    JSON.stringify(log.mock.calls),
  ]) {
    expect(text).not.toContain(hash);
    expect(text).not.toContain(token);
  }
  for (const body of [
    await status.text(),
    await conflict.text(),
    JSON.stringify(db.get("SELECT * FROM cloud_v3_publisher")),
  ]) {
    expect(body).not.toContain(token);
  }

  expect(JSON.stringify(await (await call(owner)).json())).not.toContain(hash);
  expect(() => check(token, "b")).toThrow("AUTH_FORBIDDEN");
  expect(() => check(token, "a", "other")).toThrow("AUTH_FORBIDDEN");
  expect(() => check(token, "a", create.source, grant.expiresAt)).toThrow(
    "AUTH_EXPIRED",
  );
  const next = await mint("rotate");
  expect(() => check()).toThrow("AUTH_INVALID");
  expect(check(next).generation).toBe(2);
  expect((await call(admin, { action: "revoke" })).status).toBe(200);
  expect(await (await call(owner)).json()).toMatchObject({
    value: { generation: 3 },
  });
  expect(() => db.transaction(() => check(next))).toThrow("AUTH_REVOKED");
});
for (const column of ["body", "mac"])
  test(
    "previous seal verifies and damaged " + column + " fails closed",
    async () => {
      const { f, db, mint } = await setup();
      using _db = f.db;
      const token = await mint();
      const { authorize } = await import("../../cloud/src/v3-publisher.ts");
      f.env.V3_SEAL_KEY_PREVIOUS = f.env.V3_SEAL_KEY;
      f.env.V3_SEAL_KEY = newKey();
      const check = () =>
        authorize(db, f.seal(), "a", create.source, token, Date.now());
      expect(check().generation).toBe(1);
      db.run("UPDATE cloud_v3_publisher SET " + column + "='broken'");
      expect(() => check()).toThrow("UNAVAILABLE");
    },
  );
test("configured OAuth ingress refuses publishers before OAuth lookup", async () => {
  await import("../adapters/workers-oauth/harness.ts");
  const { createConfiguredWorker } =
    await import("../../cloud/src/adapters/workers-oauth/compose.ts");
  const { f } = await setup();
  using _db = f.db;
  const response = await createConfiguredWorker().fetch(
    f.request("claim", {}, { authorization: "Bearer " + fake }),
    {
      PROJECTS: { idFromName: (name) => name, get: () => ({ fetch: f.fetch }) },
    },
  );
  expect(response.status).toBe(403);
});

const unissued = "fct_" + fake.slice(4);
const ingress = async () => {
  await import("../adapters/workers-oauth/harness.ts");
  const { createDefaultWorker, createConfiguredWorker } =
    await import("../../cloud/src/adapters/workers-oauth/compose.ts");
  return [createDefaultWorker(), createConfiguredWorker()];
};
const unreachable = {
  FORGE_CLOUD_PROJECT: "a",
  PROJECTS: {
    idFromName: (name: string) => name,
    get: () => {
      throw new Error("unexpected object lookup");
    },
  },
};
for (const method of ["GET", "POST"]) {
  test(
    method + " publisher rejects unadmitted devices before object lookup",
    async () => {
      for (const worker of await ingress()) {
        const response = await worker.fetch(
          new Request("https://fixture.example/p/other/publisher", {
            method,
            headers: { authorization: "Bearer " + unissued },
          }),
          unreachable,
        );
        expect(response.status).toBe(403);
        expect(response.headers.get("cache-control")).toBe("no-store");
      }
    },
  );
  test(
    method + " both ingress paths isolate publisher credentials",
    async () => {
      for (const worker of await ingress())
        for (const path of [
          ...[
            ...ADMIN_ROUTES,
            "command",
            "state/read",
            "state/commit",
            "claim",
            "renew",
            "release",
            "holder",
            "sync",
            "mcp",
          ].map((route) => "/p/a/" + route),
          "/mcp",
          "/authorize",
          "/oauth/token",
          "/register",
          "/.well-known/oauth-authorization-server",
          "/.well-known/oauth-protected-resource",
        ]) {
          const response = await worker.fetch(
            new Request("https://fixture.example" + path, {
              method,
              headers: { authorization: "Bearer  " + fake },
            }),
            unreachable,
          );
          expect(response.status, path).toBe(403);
        }
    },
  );
}
for (const header of [
  "Bearer " + fake.toUpperCase(),
  "Bearer  " + fake,
  "Bearer\t" + fake,
  "Bearer other, Bearer " + fake,
  "x," + fake,
  fake,
])
  test("publisher credential boundary " + header.slice(0, 12), async () => {
    const { carriesPublisher } = await import("../../cloud/src/tokens.ts");
    const req = (authorization: string) =>
      new Request(issuer, { headers: { authorization } });
    expect(carriesPublisher(req(header))).toBe(true);
    expect(carriesPublisher(req("Bearer eyJabc.xyzfpt_123.abc"))).toBe(false);
    for (const worker of await ingress())
      expect((await worker.fetch(req(header), unreachable)).status).toBe(403);
  });
test("authentication precedes parsing and ignores forged owner headers", async () => {
  const { f, device } = await setup();
  using _db = f.db;
  for (const key of [unissued, await device("admin")]) {
    const response = await f.fetch(
      new Request(issuer + "/p/a/publisher", {
        method: "POST",
        headers: { authorization: "Bearer " + key, "X-Forge-Owner": "owner" },
        body: "{",
      }),
    );
    expect([401, 403]).toContain(response.status);
    expect(response.headers.get("cache-control")).toBe("no-store");
  }
});
test("publisher revocation bypasses unavailable R2", async () => {
  const { f, db, mint, call } = await setup();
  using _db = f.db;
  await mint();
  const { publishPortableBacking, portableRosterPins, readV3Root } =
    await import("../../cloud/src/v3-store.ts");
  const { canonicalJson, digestValue } =
    await import("../../src/core/config/pointer.ts");
  const root = readV3Root(db, f.seal());
  publishPortableBacking(
    db,
    canonicalJson(root),
    "fixture",
    digestValue(root),
    portableRosterPins(root),
  );
  let reads = 0;
  f.env.FORGE_V3_PORTABLE_R2 = {
    get: () => {
      reads++;
      return Promise.resolve(null);
    },
    put: () => Promise.resolve(),
  };
  f.restart();
  expect((await call(admin, { action: "revoke" })).status).toBe(200);
  expect(reads).toBe(0);
});
test("bare publisher credentials are redacted", async () => {
  const { redactText } =
    await import("../../cloud/scripts/redact-worker-logs.mjs");
  expect(redactText(fake)).toBe("[REDACTED]");
});
test("publisher-only target refuses restore and provisioning, copied and deleted rows fail closed", async () => {
  const { f, db, mint } = await setup();
  using _db = f.db;
  const token = await mint();
  const target = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
  });
  using _target = target.db;
  const other = writableStore(target.storage);
  const row = db.get("SELECT body,mac FROM cloud_v3_publisher")!;
  other.exec(
    "CREATE TABLE cloud_v3_publisher(id INTEGER PRIMARY KEY,body TEXT,mac TEXT)",
  );
  other.run("INSERT INTO cloud_v3_publisher VALUES(1,?,?)", [
    row.body!,
    row.mac!,
  ]);
  const { authorize } = await import("../../cloud/src/v3-publisher.ts");
  expect(() =>
    authorize(other, target.seal(), "a", create.source, token, Date.now()),
  ).toThrow("UNAVAILABLE");
  db.run("DELETE FROM cloud_v3_publisher");
  expect(() =>
    authorize(db, f.seal(), "a", create.source, token, Date.now()),
  ).toThrow("UNAVAILABLE");
  expect(
    await target.send("restore", {
      page: 0,
      id: "directory:0",
      body: "[]",
      manifest: {},
    }),
  ).toMatchObject({
    status: 409,
    body: { error: { code: "RESTORE_TARGET_NOT_EMPTY" } },
  });
  expect((await target.send("provision", {})).status).toBe(503);
});
test("rotation re-signs a previous-key publisher before key retirement", async () => {
  const { f, db, mint, device, call } = await setup();
  using _db = f.db;
  await mint();
  f.env.V3_SEAL_KEY_PREVIOUS = f.env.V3_SEAL_KEY;
  f.env.V3_SEAL_KEY = newKey();
  const owner = await device("owner");
  const reply = await call(owner, { ...create, action: "rotate" });
  expect(reply.status).toBe(200);
  const { value } = (await reply.json()) as { value: { token: string } };
  delete f.env.V3_SEAL_KEY_PREVIOUS;
  const { authorize } = await import("../../cloud/src/v3-publisher.ts");
  expect(
    authorize(db, f.seal(), "a", create.source, value.token, Date.now())
      .generation,
  ).toBe(2);
});
test("publisher success and refusal replies always forbid caching", async () => {
  const { f, owner, call } = await setup();
  using _db = f.db;
  for (const token of ["", fake, admin, unissued, owner])
    for (const body of [undefined, create, { action: "unknown" }])
      expect((await call(token, body)).headers.get("cache-control")).toBe(
        "no-store",
      );
});
