import { timingSafeEqual, createHash, randomBytes } from "node:crypto";
import { expect, test, setDefaultTimeout, spyOn } from "bun:test";
import { installAwsKmsSigning } from "../../cloud/src/adapters/aws-kms/index.ts";
import { ADMIN_ROUTES } from "../../cloud/src/project.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { V3_DEK } from "../../cloud/src/v3-dek.ts";
import { bindStorageRowCipher } from "../../cloud/src/v3-rows.ts";
import { issueV3Token } from "../../cloud/src/v3-tokens.ts";
import { approverOf, wellFormed } from "../../cloud/src/tokens.ts";
import { guardFixture, newKey, probe } from "./v3-project.fixture.ts";

setDefaultTimeout(10000);
if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });
installAwsKmsSigning();
const issuer = "https://fixture.example";
const admin = "fixture-admin";
const create = { action: "create", source: "store-a", ttlMs: 60000 };
const fake = "fpt_" + "a".repeat(16) + "." + "b".repeat(43);
async function setup(
  extra: Record<string, unknown> = {},
  parts?: Parameters<typeof guardFixture>[2],
) {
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
    ...extra,
  };
  const f = guardFixture(env, undefined, parts);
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
  const call = (
    token: string,
    body?: unknown,
    route = "publisher",
    headers: Record<string, string> = {},
  ) =>
    createWorker(undefined, undefined, true).fetch(
      f.request(route, body, {
        ...(token ? { authorization: "Bearer " + token } : {}),
        ...headers,
      }),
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

function fakeKms(arn: string) {
  let online = true;
  const calls: string[] = [];
  const plaintexts = new Map<string, string>();
  const fetcher = async (input: Request) => {
    const body = JSON.parse(await input.text()) as Record<string, unknown>;
    const target = input.headers.get("x-amz-target") ?? "";
    calls.push(target);
    if (!online) return Response.json({ message: "refused" }, { status: 400 });
    if (
      target === "TrentService.Encrypt" &&
      body.KeyId === arn &&
      typeof body.Plaintext === "string"
    ) {
      const ciphertext = randomBytes(24).toString("base64");
      plaintexts.set(ciphertext, body.Plaintext);
      return Response.json({ KeyId: arn, CiphertextBlob: ciphertext });
    }
    const plaintext =
      target === "TrentService.Decrypt" &&
      body.KeyId === arn &&
      typeof body.CiphertextBlob === "string"
        ? plaintexts.get(body.CiphertextBlob)
        : undefined;
    return plaintext !== undefined
      ? Response.json({ KeyId: arn, Plaintext: plaintext })
      : Response.json({ message: "refused" }, { status: 400 });
  };
  return {
    calls,
    fetcher,
    setOnline(value: boolean) {
      online = value;
    },
  };
}
test("publisher revoke succeeds while KMS is down and login and status still fail closed", async () => {
  const arn =
    "arn:aws:kms:us-east-1:123456789012:key/123e4567-e89b-42d3-a456-426614174000";
  const kms = fakeKms(arn);
  const { f, call, device, owner, mint } = await setup(
    {
      CLERK_CLIENT_ID: "fixture-client",
      DEVICE_LOGIN_HMAC_KEY: newKey(),
      CLOUD_KEK_CURRENT: newKey(),
      CLOUD_CUSTOMER_KEYS: JSON.stringify({ a: arn }),
      CLOUD_KMS_ACCESS_KEY_ID: "test-access-key",
      CLOUD_KMS_SECRET_ACCESS_KEY: "test-secret-key",
    },
    { kmsFetch: kms.fetcher },
  );
  using _db = f.db;
  expect(
    f.db.query<{ kek_id: string }, []>(`SELECT kek_id FROM ${V3_DEK}`).get()
      ?.kek_id,
  ).toBe(arn);
  const member = await device("admin");
  const sourceHeader = { "X-Forge-Publisher-Source": create.source };
  const first = await mint();
  expect((await call(first, undefined, "inventory", sourceHeader)).status).toBe(
    200,
  );
  const outage = () => {
    kms.setOnline(false);
    f.restart();
    bindStorageRowCipher(f.storage, undefined);
  };
  outage();
  for (const response of [
    await call(owner),
    await call(owner, create),
    await call(owner, { ...create, action: "rotate" }),
    await call(admin, undefined, "status"),
    await call("", { device: "laptop", session: "s1" }, "loginstart"),
    await call(first, undefined, "inventory", sourceHeader),
  ]) {
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: { code: "KMS_UNAVAILABLE" },
    });
  }
  const beforeAdmin = kms.calls.length;
  const revoked = await call(admin, { action: "revoke" });
  expect(revoked.status).toBe(200);
  expect(revoked.headers.get("cache-control")).toBe("no-store");
  expect(await revoked.json()).toMatchObject({
    ok: true,
    value: { project: "a", source: create.source, generation: 2 },
  });
  expect(kms.calls.length).toBe(beforeAdmin);
  expect((await call(member, { action: "revoke" })).status).toBe(403);
  expect((await call(first, { action: "revoke" })).status).toBe(403);
  kms.setOnline(true);
  const refused = await call(first, undefined, "inventory", sourceHeader);
  expect(refused.status).toBe(401);
  expect(await refused.json()).toMatchObject({
    ok: false,
    error: { code: "AUTH_REVOKED" },
  });
  expect(await (await call(owner)).json()).toMatchObject({
    ok: true,
    value: { generation: 2 },
  });
  const second = await mint();
  outage();
  const beforeOwner = kms.calls.length;
  expect((await call(owner, { action: "revoke" })).status).toBe(200);
  expect(kms.calls.length).toBe(beforeOwner);
  kms.setOnline(true);
  const secondRefused = await call(
    second,
    undefined,
    "inventory",
    sourceHeader,
  );
  expect(secondRefused.status).toBe(401);
  expect(await secondRefused.json()).toMatchObject({
    ok: false,
    error: { code: "AUTH_REVOKED" },
  });
});
test("ADMIN_TOKEN can revoke on an unadmitted project while fct_ and fpt_ are refused before PROJECTS.get", async () => {
  const { authorize } = await import("../../cloud/src/v3-publisher.ts");
  for (const worker of await ingress()) {
    const { f, db, owner, mint } = await setup();
    using _db = f.db;
    const token = await mint();
    f.env.FORGE_CLOUD_PROJECT = "other";
    f.restart(false);
    let lookups = 0;
    const workerEnv = {
      FORGE_CLOUD_PROJECT: "other",
      FORGE_CLOUD_ID_PREFIX: "forge",
      ADMIN_TOKEN: admin,
      PROJECTS: {
        idFromName: (name: string) => name,
        get: () => {
          lookups++;
          return { fetch: f.fetch };
        },
      },
    };
    const send = (method: "GET" | "POST", presented: string, body?: unknown) =>
      worker.fetch(
        new Request("https://fixture.example/p/a/publisher", {
          method,
          headers: { authorization: "Bearer " + presented },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        workerEnv,
      );
    for (const method of ["GET", "POST"] as const)
      for (const presented of [owner, unissued, token, fake]) {
        const response = await send(
          method,
          presented,
          method === "POST" ? { action: "revoke" } : undefined,
        );
        expect(response.status).toBe(403);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(lookups).toBe(0);
      }
    expect((await send("GET", admin)).status).toBe(403);
    expect((await send("POST", admin, create)).status).toBe(403);
    const revoked = await send("POST", admin, { action: "revoke" });
    expect(revoked.status).toBe(200);
    expect(revoked.headers.get("cache-control")).toBe("no-store");
    expect(await revoked.json()).toMatchObject({
      ok: true,
      value: { project: "a", source: create.source, generation: 2 },
    });
    expect(lookups).toBe(3);
    expect(() =>
      authorize(db, f.seal(), "a", create.source, token, Date.now()),
    ).toThrow("AUTH_REVOKED");
  }
});
