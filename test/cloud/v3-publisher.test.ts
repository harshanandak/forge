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
  for (const route of ["inventory", "apply"])
    expect((await call(fake, {}, route)).status).toBe(404);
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
