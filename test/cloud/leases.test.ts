import { transactionalKv } from "../../cloud/conformance/storage.ts";
import { expect, mock, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Dump } from "../../cloud/src/dump.ts";
import { restoredTables } from "./restore-expect.fixture.ts";
import { releasedTables } from "../../cloud/conformance/restored.ts";
import { PAGE_FORMAT } from "../../cloud/src/dump.ts";
import { Project } from "../../cloud/src/project.ts";
import { TABLE_PROBE, type DurableStorage } from "../../cloud/src/store.ts";
import { TOKEN_LOOKUP } from "../../cloud/src/tokens.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { stockIngress } from "./stock-ingress.fixture.ts";
import { createSqliteStore } from "../../src/adapters/store-sqlite/index.ts";
import { StateOwner } from "../../src/core/state/index.ts";
import type {
  ForgeError,
  LeaseHolder,
  LeaseRecord,
  StateEvent,
} from "../../src/generated/types.ts";
import { stripGuardReads } from "./format-guard-reads.ts";
import {
  PRE_WATERMARK,
  WATERMARK_SCHEMA,
  WATERMARK_MIGRATION,
  OLD_SCHEMA,
  PUBLIC_ENV,
  setupCalls,
  badOpener,
} from "./old-schema.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: crypto.timingSafeEqual.bind(crypto),
  });
await mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
const { createConfiguredWorker } =
  await import("../../cloud/src/adapters/workers-oauth/compose.ts");
const now = 1_800_000_000_000,
  day = 86_400_000,
  minute = 60_000;
const holder = (device = "phone", session = device): LeaseHolder => ({
  actor: { kind: "agent", id: "builder" },
  session: { id: session, device },
});
type Device = { id: string; token: string; device: string };
type Via = "direct" | "worker" | "configured";
const defaults = {
  subject: "issue",
  holder: holder(),
  generation: 1,
  ttlMs: minute,
};
function fixture(env?: unknown) {
  const clock = spyOn(Date, "now").mockReturnValue(now);
  const db = new Database(":memory:"),
    values = new Map<string, unknown>(),
    // Every statement, transaction and key-value call, so setup or a stray read shows even when no row changes.
    calls: string[] = [];
  let failRelease = false;
  let failMigration: ((id: string) => void) | undefined;
  let failRestoredRelease = false;
  let claimNumber = 0;
  const storage: DurableStorage = {
    sql: {
      exec: (sql, ...bindings) => {
        calls.push(sql);
        if (
          sql === "INSERT INTO state_migrations(id) VALUES (?)" &&
          typeof bindings[0] === "string"
        )
          failMigration?.(bindings[0]);
        if (
          (failRelease ||
            (failRestoredRelease &&
              bindings.some(
                (v) => typeof v === "string" && v.includes(":lease.released@1"),
              ))) &&
          sql.startsWith("INSERT INTO state_events")
        )
          throw new Error("injected event failure");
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
    ...transactionalKv(
      values,
      (body) => {
        calls.push("transaction");
        return db.transaction(body)();
      },
      (key) => calls.push(`put ${key}`),
    ),
    get: (key) => {
      calls.push(`get ${key}`);
      return Promise.resolve(values.get(key));
    },
    delete: (key) => {
      calls.push(`delete ${key}`);
      return Promise.resolve(values.delete(key));
    },
  };
  const projectEnv = {
    DIRECTORY: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: () =>
          Promise.resolve(Response.json({ ok: true, value: { active: true } })),
      }),
    },
    ...((env as Record<string, unknown> | undefined) ?? {}),
  };
  let project = new Project({ storage }, projectEnv);
  const bindings = {
    ADMIN_TOKEN: "fixture-admin",
    FORGE_CLOUD_PROJECT: "a",
    PROJECTS: { idFromName: (name: string) => name, get: () => project },
  };
  async function send(
    route: string,
    input?: unknown,
    token = "owner",
    expiry = now + 2 * day,
  ) {
    const headers =
      token === "owner"
        ? { "X-Forge-Owner": "phone", "X-Forge-Owner-Expires": String(expiry) }
        : { authorization: `Bearer ${token}` };
    const response = await project.fetch(
      new Request(`https://fixture.example/p/a/${route}`, {
        method: input === undefined ? "GET" : "POST",
        headers,
        ...(input === undefined ? {} : { body: JSON.stringify(input) }),
      }),
    );
    return {
      status: response.status,
      body: (await response.json()) as { value: unknown; error?: ForgeError },
    };
  }
  // One request to /p/a/<route>, straight to the Project or through a real Worker; the calls it made come back.
  async function raw(
    route: string,
    input: unknown,
    headers: Record<string, string>,
    via: Via = "direct",
    ingress?: ReturnType<typeof stockIngress>,
    label?: string,
  ) {
    const request = new Request(`https://fixture.example/p/a/${route}`, {
      method: input === undefined ? "GET" : "POST",
      headers,
      ...(input === undefined
        ? {}
        : {
            body:
              input instanceof ReadableStream ? input : JSON.stringify(input),
            duplex: "half",
          }),
    });
    calls.length = 0;
    const response =
      (await ingress?.observe(request, bindings, label)) ??
      (via === "direct"
        ? await project.fetch(request)
        : await (
            via === "worker" ? createWorker() : createConfiguredWorker()
          ).fetch(request, bindings));
    return {
      status: response.status,
      body: (await response.json()) as { value: unknown; error?: ForgeError },
      calls: [...calls],
    };
  }
  const write = (
    route: string,
    input: Record<string, unknown>,
    token: string,
    expiry?: number,
  ) => send(route, { ...defaults, requestId: route, ...input }, token, expiry);
  const issue = async (device = "phone", session: string | null = device) => {
    const reply = await send("devices", {
      device,
      ...(session === null ? {} : { session }),
      ttlMs: 2 * day,
    });
    expect(reply.status).toBe(200);
    return reply.body.value as Device;
  };
  const claim = async (
    subject: string,
    device: Device,
    session = device.device,
  ) => {
    const input = {
      subject,
      holder: holder(device.device, session),
      requestId: `${subject}:${device.device}:${++claimNumber}`,
    };
    const reply = await write("claim", input, device.token);
    expect(reply.status).toBe(200);
    return reply.body.value as LeaseRecord;
  };
  const lookup = async (subject = "issue") =>
    (await send(`holder?subject=${subject}`)).body.value as LeaseRecord | null;
  const row = (sql: string, id: string) => db.query(sql).get(id);
  const rows = (table: string) =>
    db.query(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];
  // Schema definitions, every row (ledgers included) and the key-value entries, read straight from the fixture.
  const snapshot = () => {
    const schema = db
      .query("SELECT type, name, sql FROM sqlite_schema ORDER BY 1, 2")
      .all() as { type: string; name: string }[];
    const tables = schema.filter((s) => s.type === "table");
    return JSON.stringify([
      schema,
      tables.map((t) => rows(t.name)),
      [...values],
    ]);
  };
  return {
    db,
    storage,
    calls,
    raw,
    snapshot,
    // A new Project over the same storage: nothing it has not read is set up.
    reopen: () => {
      project = new Project({ storage }, projectEnv);
    },
    // The object as an older deploy left it.
    cold: () => {
      for (const sql of OLD_SCHEMA) {
        if (
          sql.startsWith("ALTER TABLE domain_cloud_tokens") &&
          !db
            .query(
              "SELECT name FROM sqlite_master WHERE name='domain_cloud_tokens'",
            )
            .get()
        )
          continue;
        db.run(sql);
      }
      project = new Project({ storage });
    },
    send,
    write,
    issue,
    claim,
    lookup,
    clock,
    row,
    rows,
    setApprover: (device: Device, approver: string) => {
      db.run("UPDATE domain_cloud_tokens SET approver=? WHERE id=?", [
        approver,
        device.id,
      ]);
    },
    revoke: (device: Device) => send("revoke", { id: device.id }),
    failMigration: (inject?: (id: string) => void) => {
      failMigration = inject;
    },
    failRestore: () => {
      failRestoredRelease = true;
    },
    fail: () => {
      failRelease = true;
    },
    [Symbol.dispose]: () => {
      db.close();
      clock.mockRestore();
    },
  };
}

test.each(["devices", "whole restore", "page zero"] as const)(
  "stock Worker permits fresh admin %s on the configured project",
  async (mode) => {
    using source = fixture();
    const seeded = await source.issue();
    await source.claim("issue", seeded);
    const dump = (await source.send("dump")).body.value as Dump;
    const body =
      mode === "devices"
        ? { device: "seed", ttlMs: day }
        : mode === "whole restore"
          ? dump
          : {
              format: PAGE_FORMAT,
              page: 0,
              last: false,
              next: "next",
              tables: dump.tables,
            };
    using target = fixture();
    const ingress = stockIngress("configured");
    const reply = await target.raw(
      mode === "devices" ? "devices" : "restore",
      body,
      { authorization: "Bearer fixture-admin" },
      "configured",
      ingress,
      mode,
    );
    expect(reply.status).toBe(200);
    ingress.expect([mode]);
  },
  10_000,
);

test("stock Worker serves provisioned project administration and reads", async () => {
  using f = fixture();
  const device = await f.issue();
  const ingress = stockIngress("configured");
  const admin = { authorization: "Bearer fixture-admin" };
  for (const [route, input, headers] of [
    ["devices", { device: "second", ttlMs: day }, admin],
    ["upgrade", {}, admin],
    ["status", undefined, admin],
    ["dump", undefined, admin],
    [
      "holder?subject=issue",
      undefined,
      { authorization: `Bearer ${device.token}` },
    ],
    ["revoke", { id: device.id }, admin],
  ] as const)
    expect((await f.raw(route, input, headers, "worker", ingress)).status).toBe(
      200,
    );
  ingress.expect([
    "POST /p/a/devices",
    "POST /p/a/upgrade",
    "GET /p/a/status",
    "GET /p/a/dump",
    "GET /p/a/holder",
    "POST /p/a/revoke",
  ]);
}, 10_000);

test("an interrupted holder lookup returns 503 and no lease answer", async () => {
  using f = fixture();
  const device = await f.issue();
  await f.claim("issue", device);
  const was = f.snapshot();
  const read = f.storage.sql.exec.bind(f.storage.sql);
  const fault = spyOn(f.storage.sql, "exec").mockImplementation(
    (statement, ...params) => {
      if (statement.includes("FROM state_leases"))
        throw Object.assign(new Error("private storage problem"), {
          retryable: true,
        });
      return read(statement, ...params);
    },
  );
  const reply = await f.raw(
    "holder?subject=issue",
    undefined,
    { authorization: "Bearer " + device.token },
    "worker",
  );
  fault.mockRestore();
  expect(reply.status).toBe(503);
  expect<unknown>(reply.body).toEqual({
    ok: false,
    error: {
      code: "UNAVAILABLE",
      message: "Project temporarily unavailable",
      retry: "safe",
    },
  });
  expect(f.snapshot()).toBe(was);
}, 10_000);

test("public and admin reads never initialize a reopened Project", async () => {
  for (const old of [false, true]) {
    using f = fixture();
    await f.issue();
    if (old) f.cold();
    for (const [path, body, status] of [
      ["/p/a/loginpoll", "{", 400],
      ["/p/a/loginpoll", '{"device_code":"invalid"}', old ? 503 : 400],
      ["/device", undefined, 200],
      ["/lane-approval/unknown", undefined, 404],
      ["/p/a/dump?cursor=bad", undefined, 400],
      ["/p/a/status", undefined, 200],
      ["/p/a/dump", undefined, 200],
    ] as const) {
      const was = f.snapshot();
      f.calls.length = 0;
      const project = new Project({ storage: f.storage }, PUBLIC_ENV);
      const response = await project.fetch(
        new Request(`https://fixture.example${path}`, {
          method: body === undefined ? "GET" : "POST",
          ...(body === undefined ? {} : { body }),
        }),
      );
      expect([
        old,
        path,
        response.status,
        setupCalls(f.calls),
        f.snapshot() === was,
      ]).toEqual([old, path, status, [], true]);
      if (response.status === 503)
        expect(await response.json()).toMatchObject({
          error: { code: "UNAVAILABLE" },
        });
    }
  }
}, 30_000);

test("login refuses without setup until an upgrade adds the token approver column", async () => {
  using f = fixture();
  await f.issue();
  f.db.run("ALTER TABLE domain_cloud_tokens DROP COLUMN approver");
  f.db.run("DELETE FROM state_migrations WHERE id='014_cloud_token_approver'");
  f.reopen();
  const login = async (path: string, body: string) => {
    f.calls.length = 0;
    const project = new Project({ storage: f.storage }, PUBLIC_ENV);
    const response = await project.fetch(
      new Request(`https://fixture.example${path}`, { method: "POST", body }),
    );
    return [
      response.status,
      await response.json(),
      setupCalls(f.calls),
    ] as const;
  };
  const was = f.snapshot();
  for (const [path, body] of [
    ["/p/a/loginstart", '{"device":"laptop-1"}'],
    ["/p/a/loginpoll", '{"device_code":"invalid"}'],
  ] as const) {
    const [status, reply, calls] = await login(path, body);
    expect([status, calls]).toEqual([503, []]);
    expect(reply).toEqual({
      ok: false,
      error: {
        code: "UNAVAILABLE",
        message: "Device login temporarily unavailable. Start a new login.",
        retry: "reconcile_first",
      },
    });
  }
  expect(f.snapshot()).toBe(was);
  const auth = { authorization: "Bearer fixture-admin" };
  expect(
    (await f.raw("upgrade", undefined, auth, "configured")).body.value,
  ).toMatchObject({ ready: false, pending: ["014_cloud_token_approver"] });
  expect((await f.raw("upgrade", {}, auth, "configured")).status).toBe(200);
  const [status] = await login("/p/a/loginpoll", '{"device_code":"invalid"}');
  expect(status).toBe(400);
}, 30_000);

test("invalid admin fields cannot initialize or provision storage", async () => {
  for (const old of [false, true]) {
    using f = fixture();
    if (old) {
      await f.issue();
      f.cold();
    }
    for (const [route, input] of [
      ["devices", { device: "phone", ttlMs: 90 * day + 1 }],
      ["devices", { device: "phone", ttlMs: day, agent: 5 }],
      ["revoke", { id: "" }],
    ] as const) {
      f.reopen();
      const was = f.snapshot();
      const got = await f.raw(route, input, {});
      expect([
        got.status,
        got.body.error?.code,
        setupCalls(got.calls),
        f.snapshot() === was,
      ]).toEqual([400, "INPUT_INVALID", [], true]);
    }
  }
}, 30_000);

test.each(["constructor", "dump", "cleanup"] as const)(
  "loaded bad opener is caught at %s request assertion",
  async (mode) => {
    using f = fixture();
    if (mode === "cleanup") {
      using source = fixture();
      const page = (await source.send("dump?cursor=start")).body
        .value as object;
      expect(
        (await f.send("restore", { ...page, last: false, next: "next" }))
          .status,
      ).toBe(200);
    } else await f.issue();
    for (const sql of OLD_SCHEMA) f.db.run(sql);
    const Constructor = await badOpener(mode);
    f.calls.length = 0;
    const project = new Constructor({ storage: f.storage }, PUBLIC_ENV);
    const response = await project.fetch(
      new Request(
        `https://fixture.example${mode === "constructor" ? "/device" : mode === "dump" ? "/p/a/dump?cursor=bad" : "/p/a/restore"}`,
        mode === "cleanup" ? { method: "POST", body: "{}" } : {},
      ),
    );
    expect(response.status).toBe(mode === "constructor" ? 200 : 400);
    expect(() => expect(setupCalls(f.calls)).toEqual([])).toThrow("toEqual");
  },
  30_000,
);

test("refused restore cleanup reuses schema without initialization", async () => {
  using source = fixture();
  await source.issue();
  const page = (await source.send("dump?cursor=start")).body.value as Record<
    string,
    unknown
  >;
  using f = fixture();
  expect(
    (await f.send("restore", { ...page, last: false, next: "next" })).status,
  ).toBe(200);
  for (const sql of OLD_SCHEMA) f.db.run(sql);
  f.reopen();
  const got = await f.raw("restore", {}, {});
  expect([got.status, setupCalls(got.calls)]).toEqual([400, []]);
  expect(await f.storage.get("restore:next")).toBeUndefined();
}, 30_000);

test("failed initialization rolls back historical setup and can retry on the same handle", async () => {
  using f = fixture();
  await f.issue();
  for (const sql of OLD_SCHEMA) f.db.run(sql);
  const was = f.snapshot();
  let fail = true;
  const storage: DurableStorage = {
    ...f.storage,
    sql: {
      exec: (sql, ...bindings) => {
        if (
          fail &&
          sql.startsWith(
            "CREATE TABLE IF NOT EXISTS domain_cloud_browser_attempts",
          )
        )
          throw new Error("injected migration failure");
        return f.storage.sql.exec(sql, ...bindings);
      },
    },
  };
  const project = new Project({ storage });
  const write = () =>
    project.fetch(
      new Request("https://fixture.example/p/a/claim", {
        method: "POST",
        headers: FORGED,
        body: JSON.stringify({ ...defaults, requestId: "retry-migration" }),
      }),
    );
  const logged = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    expect((await write()).status).toBe(500);
    expect(f.snapshot()).toBe(was);
    fail = false;
    expect((await write()).status).toBe(200);
    expect(
      f.db
        .query(
          "SELECT id FROM state_migrations WHERE id='004_cloud_browser_attempts'",
        )
        .get(),
    ).not.toBeNull();
  } finally {
    logged.mockRestore();
  }
}, 30_000);

for (const route of ["claim", "renew"])
  for (const auth of ["device", "owner"]) {
    test(`${auth} ${route} enforces both limits, exact boundaries and refusal replay`, async () => {
      using f = fixture();
      const device = await f.issue(),
        token = auth === "device" ? device.token : "owner";
      for (const limit of [day, 10 * minute]) {
        const expiry = now + (limit === day ? 2 * day : limit),
          subject = `issue:${limit}`;
        f.db.run("UPDATE domain_cloud_tokens SET expires_at=? WHERE id=?", [
          expiry,
          device.id,
        ]);
        const send = (operation: string, ttlMs: unknown, requestId: string) =>
          f.write(operation, { subject, ttlMs, requestId }, token, expiry);
        if (route === "renew")
          expect((await send("claim", minute, `seed-${limit}`)).status).toBe(
            200,
          );
        const before = await f.lookup(subject),
          requestId = `${route}-${limit}`;
        const priorIds = new Set(
          f.rows("domain_cloud_requests").map((r) => r.request_id),
        );
        const refused = await send(route, limit + 1, requestId);
        expect(refused.status).toBe(400);
        expect(refused.body.error?.code).toBe("INPUT_INVALID");
        expect(refused.body.error?.message).toMatch(
          limit === day
            ? /24\s*(?:hours?|h)|86400000/i
            : /token.*expir|expir.*token/i,
        );
        expect(await f.lookup(subject)).toEqual(before);
        expect(
          f
            .rows("domain_cloud_requests")
            .filter((r) => !priorIds.has(r.request_id))
            .map((r) => r.outcome),
        ).toEqual(["INPUT_INVALID"]);
        f.clock.mockReturnValue(now + 1);
        expect(await send(route, limit + 1, requestId)).toEqual(refused);
        f.clock.mockReturnValue(now);
        const accepted = await send(route, limit, `boundary-${limit}`);
        expect(accepted.status).toBe(200);
        expect(accepted.body.value).toMatchObject({
          expiresAt: new Date(now + limit).toISOString(),
        });
        for (const ttlMs of [0, -1, 1.5, "60000"]) {
          const invalid = await send(route, ttlMs, `bad-${limit}-${ttlMs}`);
          expect(invalid.status).toBe(400);
          expect(invalid.body.error?.code).toBe("INPUT_INVALID");
          expect(await f.lookup(subject)).toEqual(
            accepted.body.value as LeaseRecord,
          );
        }
      }
    }, 30_000);
  }
const SESSION_REFUSAL = "The request names a session other than the token's";
for (const route of ["claim", "renew", "release"])
  test(`a session-bound token cannot ${route} as another session, on a first write or a replay`, async () => {
    using f = fixture();
    const s1 = await f.issue("phone", "s1"),
      s2 = await f.issue("phone", "s2");
    const held = await f.claim("issue:held", s1, "s1"),
      subject = route === "claim" ? "issue:free" : "issue:held";
    const as = (session: string, requestId: string) => ({
      subject,
      holder: holder("phone", session),
      generation: held.generation,
      ttlMs: minute,
      requestId,
    });
    const state = () => [
      f.rows("state_leases"),
      f.rows("state_events"),
      f.rows("domain_cloud_requests"),
    ];
    const refused = async (requestId: string) => {
      const reply = await f.write(route, as("s1", requestId), s2.token);
      expect([
        reply.status,
        reply.body.error?.code,
        reply.body.error?.message,
      ]).toEqual([403, "AUTH_DEVICE_MISMATCH", SESSION_REFUSAL]);
    };
    const before = state();
    await refused("shared-id");
    expect(state()).toEqual(before);
    // The refusal recorded nothing, so the honest request may reuse the id.
    const honest = await f.write(route, as("s1", "shared-id"), s1.token);
    expect(honest.status).toBe(200);
    // A replay by the other session's token is refused, never answered from the receipt.
    const after = state();
    expect(after).not.toEqual(before);
    await refused("shared-id");
    expect(state()).toEqual(after);
  }, 30_000);
test("a sessionless device token keeps the device as its boundary on the raw lease routes", async () => {
  using f = fixture();
  const bare = await f.issue("phone", null);
  for (const session of ["s1", "s2"]) {
    const reply = await f.write(
      "claim",
      {
        subject: `issue:${session}`,
        holder: holder("phone", session),
        requestId: `bare-${session}`,
      },
      bare.token,
    );
    expect(reply.status).toBe(200);
  }
}, 30_000);
test("revoke releases matching leases, records releases and preserves other holders", async () => {
  using f = fixture();
  const phone = await f.issue(),
    laptop = await f.issue("laptop");
  const otherSession = await f.issue("phone", "other");
  await f.claim("issue:revoke-1", phone);
  await f.claim("issue:revoke-2", phone);
  const before = await f.claim("issue:other", laptop);
  const session = await f.claim("issue:session", otherSession, "other");
  const revoked = await f.revoke(phone);
  expect(revoked.status).toBe(200);
  expect(revoked.body.value).toMatchObject({
    released: ["issue:revoke-1", "issue:revoke-2"],
  });
  for (const subject of ["issue:revoke-1", "issue:revoke-2"])
    expect(await f.lookup(subject)).toMatchObject({
      releasedAt: new Date(now).toISOString(),
    });
  const releases = f
    .rows("state_events")
    .filter((row) => String(row.body).includes("lease.released@1"));
  expect(releases).toHaveLength(2);
  expect(await f.lookup("issue:other")).toEqual(before);
  expect(await f.lookup("issue:session")).toEqual(session);
  const next = await f.claim("issue:revoke-1", laptop);
  expect(next).toMatchObject({ generation: 2, holder: holder("laptop") });
  const repeated = await f.revoke(phone);
  expect(repeated.status).toBe(200);
  expect(repeated.body.value).toMatchObject({
    device: "phone",
    session: "phone",
  });
  expect(
    (repeated.body.value as { released?: string[] }).released ?? [],
  ).toEqual([]);
  expect(await f.lookup("issue:revoke-1")).toEqual(next);
  const unknown = await f.send("revoke", { id: "unknown" });
  expect(unknown.status).toBe(400);
  expect(unknown.body.error?.code).toBe("INPUT_INVALID");
  expect(await f.lookup("issue:other")).toEqual(before);
}, 30_000);

for (const session of ["phone", null]) {
  test(`revoke preserves a valid sibling, excludes expired or revoked siblings (session ${session})`, async () => {
    using f = fixture();
    const first = await f.issue("phone", session),
      second = await f.issue("phone", session);
    const expired = await f.issue("phone", session),
      revoked = await f.issue("phone", session);
    await f.revoke(revoked);
    f.db.run("UPDATE domain_cloud_tokens SET expires_at=? WHERE id=?", [
      now,
      expired.id,
    ]);
    // A token bound to a session claims only as it, so another session's lease needs its own token.
    const before = await f.claim("issue:phone", first);
    await f.claim(
      "issue:other",
      session === null ? first : await f.issue("phone", "other"),
      "other",
    );
    const reply = await f.revoke(first);
    expect(reply.status).toBe(200);
    expect(reply.body.value).toMatchObject({ released: [] });
    expect(await f.lookup("issue:phone")).toEqual(before);
    const last = await f.revoke(second);
    expect(last.status).toBe(200);
    expect(last.body.value).toMatchObject({
      released:
        session === null ? ["issue:other", "issue:phone"] : ["issue:phone"],
    });
  }, 30_000);
}

test("revoke by approver revokes only that person's tokens", async () => {
  using f = fixture();
  const approver = "a".repeat(64),
    otherApprover = "b".repeat(64);
  const first = await f.issue("phone"),
    second = await f.issue("tablet"),
    other = await f.issue("laptop");
  await f.issue("legacy");
  for (const device of [first, second]) f.setApprover(device, approver);
  f.setApprover(other, otherApprover);
  const reply = await f.send("revoke", { approver });
  expect(reply.status).toBe(200);
  const value = reply.body.value as {
    revoked: { device: string }[];
    released: string[];
  };
  expect(value.revoked.map((token) => token.device)).toEqual([
    "phone",
    "tablet",
  ]);
  expect(value.released).toEqual([]);
  const rows: Record<string, Record<string, unknown>> = {};
  for (const row of f.rows("domain_cloud_tokens"))
    rows[String(row.device)] = row;
  for (const device of ["phone", "tablet"])
    expect(rows[device]).toMatchObject({ revoked_at: now });
  for (const device of ["laptop", "legacy"])
    expect(rows[device]).toMatchObject({ revoked_at: null });
}, 30_000);

test("revoke by approver releases leases only when no live token covers the device", async () => {
  using f = fixture();
  const approver = "a".repeat(64),
    otherApprover = "b".repeat(64);
  const phone = await f.issue("phone"),
    tablet = await f.issue("tablet"),
    other = await f.issue("laptop"),
    covered = await f.issue("shared"),
    covering = await f.issue("shared");
  for (const device of [phone, tablet, covered])
    f.setApprover(device, approver);
  for (const device of [other, covering]) f.setApprover(device, otherApprover);
  await f.claim("issue:approver-phone", phone);
  await f.claim("issue:approver-tablet", tablet);
  const beforeOther = await f.claim("issue:other", other);
  const beforeCovered = await f.claim("issue:covered", covered);
  const reply = await f.send("revoke", { approver });
  expect(reply.status).toBe(200);
  expect(reply.body.value).toMatchObject({
    released: ["issue:approver-phone", "issue:approver-tablet"],
  });
  for (const subject of ["issue:approver-phone", "issue:approver-tablet"])
    expect(await f.lookup(subject)).toMatchObject({
      releasedAt: new Date(now).toISOString(),
    });
  expect(await f.lookup("issue:other")).toEqual(beforeOther);
  expect(await f.lookup("issue:covered")).toEqual(beforeCovered);
}, 30_000);

test("revoke approver input conflicts and malformed digests are invalid", async () => {
  using f = fixture();
  const device = await f.issue();
  const approver = "a".repeat(64);
  const before = f.snapshot();
  for (const input of [
    { id: device.id, approver },
    {},
    { approver: "g".repeat(64) },
    { approver: "A".repeat(64) },
    { approver: "a".repeat(63) },
    { approver: 5 },
  ]) {
    const reply = await f.send("revoke", input);
    expect([reply.status, reply.body.error?.code]).toEqual([
      400,
      "INPUT_INVALID",
    ]);
  }
  expect(f.snapshot()).toBe(before);
}, 30_000);

test("the approver migration upgrades an existing token table without losing rows", async () => {
  using f = fixture();
  await f.issue("phone");
  await f.issue("laptop");
  const before = f.rows("domain_cloud_tokens").map((row) => ({
    id: row.id,
    device: row.device,
    session: row.session,
  }));
  f.db.run(
    "CREATE TABLE domain_cloud_tokens_legacy (id TEXT PRIMARY KEY, hash TEXT NOT NULL, device TEXT NOT NULL, session TEXT, agent TEXT, harness TEXT, expires_at INTEGER NOT NULL, revoked_at INTEGER)",
  );
  f.db.run(
    "INSERT INTO domain_cloud_tokens_legacy (id, hash, device, session, agent, harness, expires_at, revoked_at) SELECT id, hash, device, session, agent, harness, expires_at, revoked_at FROM domain_cloud_tokens",
  );
  f.db.run("DROP TABLE domain_cloud_tokens");
  f.db.run(
    "ALTER TABLE domain_cloud_tokens_legacy RENAME TO domain_cloud_tokens",
  );
  f.db.run("DELETE FROM state_migrations WHERE id='014_cloud_token_approver'");
  f.reopen();
  const probe = await f.issue("probe");
  const columns = f.db
    .query("PRAGMA table_info(domain_cloud_tokens)")
    .all()
    .map((row) => String((row as { name: string }).name));
  expect(columns).toContain("approver");
  const rows = f.rows("domain_cloud_tokens");
  expect(
    rows
      .filter((row) => row.id !== probe.id)
      .map((row) => ({
        id: row.id,
        device: row.device,
        session: row.session,
        approver: row.approver,
      })),
  ).toEqual(before.map((row) => ({ ...row, approver: null })));
  expect(rows.find((row) => row.id === probe.id)).toMatchObject({
    approver: null,
  });
}, 30_000);

test("a release event failure rolls revocation and lease releases back together", async () => {
  using f = fixture();
  const phone = await f.issue();
  const before = await f.claim("issue:atomic", phone);
  f.fail();
  expect((await f.revoke(phone)).status).toBe(500);
  expect(
    f.row("SELECT revoked_at FROM domain_cloud_tokens WHERE id=?", phone.id),
  ).toEqual({ revoked_at: null });
  expect(await f.lookup("issue:atomic")).toEqual(before);
  expect(
    (await f.send("holder?subject=issue:atomic", undefined, phone.token))
      .status,
  ).toBe(200);
}, 30_000);

for (const route of ["acquire", "renew"]) {
  test(`core ${route} refuses Date overflow without writing`, async () => {
    const opened = await createSqliteStore(import.meta.dirname).open({
      path: ":memory:",
      readOnly: false,
    });
    if (!opened.ok) throw new Error(opened.unavailable.reason);
    const db = opened.handle.value;
    await using f = {
      rows: (table: string) => db.all(`SELECT * FROM ${table}`),
      [Symbol.asyncDispose]: () => opened.handle.close(),
    };
    const owner = new StateOwner(db, { now: () => now });
    owner.initialize();
    const ns = "forge/work",
      subject = "issue",
      held = holder(),
      duration = 8_640_000_000_000_001 - now;
    if (route === "renew") owner.acquire(ns, subject, held, minute, "seed");
    const tables = ["state_leases", "state_events", "state_requests"],
      before = tables.map(f.rows);
    const write = () =>
      route === "acquire"
        ? owner.acquire(ns, subject, held, duration, "date")
        : owner.renew(ns, { subject, holder: held, generation: 1 }, duration);
    let code: string | undefined;
    try {
      write();
    } catch (error) {
      code = (error as { error?: ForgeError }).error?.code;
    }
    expect(code).toBe("INPUT_INVALID");
    expect(tables.map(f.rows)).toEqual(before);
  }, 30_000);
}

test("whole and paged restores preserve a refusal while a replacement token records its own refusal", async () => {
  for (const [route, createdAt] of [
    ["dump", now - minute + 123],
    ["dump?cursor=start", now - minute + 123],
    ["dump", 0],
    ["dump?cursor=start", 0],
  ] as const) {
    using source = fixture();
    const phone = await source.issue();
    const input = { ttlMs: day + 1, requestId: "oversized" };
    const refused = await source.write("claim", input, phone.token);
    expect(refused.status).toBe(400);
    expect(refused.body.error?.code).toBe("INPUT_INVALID");
    // SQLite's trigger has its own clock; pin the stored witness independently.
    source.db.run("UPDATE domain_cloud_requests SET created_at=?", [createdAt]);
    const dump = await source.send(route);
    expect(dump.status).toBe(200);
    using target = fixture();
    target.clock.mockReturnValue(now + minute);
    const restored = await target.send("restore", dump.body.value);
    expect(restored.status).toBe(200);
    expect(target.rows("domain_cloud_requests")).toEqual(
      source.rows("domain_cloud_requests"),
    );
    const token = (await target.issue()).token;
    expect(await target.write("claim", input, token)).toEqual(refused);
    const after = target.rows("domain_cloud_requests");
    expect(after).toHaveLength(source.rows("domain_cloud_requests").length + 1);
    for (const row of source.rows("domain_cloud_requests"))
      expect(after).toContainEqual(row);
    expect(await target.write("claim", input, token)).toEqual(refused);
    expect(target.rows("domain_cloud_requests")).toEqual(after);
  }
}, 30_000);

for (const route of ["dump", "dump?cursor=start"])
  for (const delta of [0, 1])
    test(`request age at restore clock plus 60 seconds plus ${delta} ms: ${route}`, async () => {
      using source = fixture();
      const phone = await source.issue();
      expect(
        (await source.write("claim", { ttlMs: day + 1 }, phone.token)).status,
      ).toBe(400);
      const restoreAt = now + minute;
      source.db.run("UPDATE domain_cloud_requests SET created_at=?", [
        restoreAt + minute + delta,
      ]);
      const dumped = await source.send(route);
      expect(dumped.status).toBe(200);
      using target = fixture();
      target.clock.mockReturnValue(restoreAt);
      const before = target.snapshot();
      const restored = await target.send("restore", dumped.body.value);
      expect(restored.status).toBe(delta === 0 ? 200 : 400);
      if (delta === 0)
        expect(target.rows("domain_cloud_requests")).toEqual(
          source.rows("domain_cloud_requests"),
        );
      else {
        expect(restored.body.error?.code).toBe("INPUT_INVALID");
        expect(target.snapshot()).toBe(before);
      }
    }, 30_000);

test("a legacy page restores a missing request age as epoch zero after the clock advances", async () => {
  using source = fixture();
  const phone = await source.issue();
  expect(
    (await source.write("claim", { ttlMs: day + 1 }, phone.token)).status,
  ).toBe(400);
  const reply = await source.send("dump?cursor=start");
  expect(reply.status).toBe(200);
  const page = reply.body.value as Dump;
  page.format = "forge-cloud-dump-page/1";
  delete page.tables.domain_cloud_command_receipts;
  for (const row of page.tables.domain_cloud_requests!) delete row.created_at;
  using target = fixture();
  target.clock.mockReturnValue(now + minute);
  expect((await target.send("restore", page)).status).toBe(200);
  expect(target.rows("domain_cloud_requests")).toEqual(
    source
      .rows("domain_cloud_requests")
      .map((row) => ({ ...row, created_at: 0 })),
  );
}, 30_000);

// A cold object is an older deploy's database, opened afresh. A refused credential or a holder read must
// set nothing up: the recorded calls stand beside the snapshot, so an idempotent CREATE fails too.
type Fixture = ReturnType<typeof fixture>;
const INVENTED = `fct_0123456789abcdef.${"A".repeat(43)}`;
const FORGED = { "X-Forge-Owner": "phone", "X-Forge-Owner-Expires": "9e12" };
const ROUTES = ["holder?subject=issue", "claim", "renew", "release"];
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const PROVISIONED = "get provisioned";
const TOKEN_READS = [PROVISIONED, TABLE_PROBE, TOKEN_LOOKUP];
const LEASE_READS = [
  ...TOKEN_READS,
  "SELECT body FROM state_leases WHERE namespace=? AND subject=?",
];
// What a request did: status, error code or value, calls beyond `allowed`, and whether storage changed.
const ROOT_OR_STAGE_PROBE =
  "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('cloud_v3_root','cloud_v3_restore','cloud_v3_backing','cloud_v3_dek')";
const outcome = (
  f: Fixture,
  was: string,
  got: Awaited<ReturnType<Fixture["raw"]>>,
  allowed = TOKEN_READS,
) => {
  const probe = got.calls.indexOf(ROOT_OR_STAGE_PROBE);
  const withoutProbe =
    probe === -1 ? got.calls : got.calls.filter((_, at) => at !== probe);
  const afterGuard = stripGuardReads(withoutProbe);
  return [
    got.status,
    got.body.error?.code ?? got.body.value,
    afterGuard.filter((sql) => !allowed.includes(sql)),
    f.snapshot() === was,
  ];
};
// Every route, each on a fresh Project, is refused with `code`; only `allowed` reads run and nothing changes.
async function refused(
  f: Fixture,
  name: string,
  headers: Record<string, string>,
  vias: readonly Via[],
  code: string,
  allowed = TOKEN_READS,
) {
  const was = f.snapshot();
  for (const route of ROUTES)
    for (const via of vias) {
      f.reopen();
      const body =
        route === ROUTES[0] ? undefined : { ...defaults, requestId: "c" };
      const got = await f.raw(route, body, headers, via);
      const done = [name, route, via, ...outcome(f, was, got, allowed)];
      expect(done).toEqual([name, route, via, 401, code, [], true]);
    }
}
const set = (column: string) =>
  `UPDATE domain_cloud_tokens SET ${column}=? WHERE id=?`;
const own = (d: Device) => d.token;
const wrong = (d: Device) => `${d.token.slice(0, 21)}${"B".repeat(43)}`;
const REFUSED: [string, (d: Device) => string, string, string][] = [
  ["an invented id", () => INVENTED, "", "AUTH_INVALID"],
  ["a wrong secret", wrong, "", "AUTH_INVALID"],
  ["a revoked token", own, set("revoked_at"), "AUTH_REVOKED"],
  ["a token expiring now", own, set("expires_at"), "AUTH_EXPIRED"],
  ["no token table", own, "DROP TABLE domain_cloud_tokens", "AUTH_INVALID"],
];

test("a refused device token never sets up a cold object on any raw route, direct or through the Worker", async () => {
  for (const [name, token, change, code] of REFUSED) {
    using f = fixture();
    const device = await f.issue();
    if (change !== "")
      f.db.run(change, change.includes("?") ? [now, device.id] : []);
    f.cold();
    const via = ["direct", "worker"] as const;
    await refused(f, name, bearer(token(device)), via, code);
  }
}, 60_000);

test("an unprovisioned object runs no SQL on any raw route, a staged restore and an owner read included", async () => {
  using f = fixture();
  await f.storage.put("restore:next", 1);
  const via = ["direct", "worker"] as const;
  await refused(f, "unprovisioned", bearer(INVENTED), via, "AUTH_INVALID", [
    PROVISIONED,
  ]);
  const was = f.snapshot();
  f.reopen();
  const owner = await f.raw("holder?subject=issue", undefined, FORGED);
  expect(outcome(f, was, owner, [PROVISIONED])).toEqual([200, null, [], true]);
}, 30_000);

test("a missing bearer or forged owner headers grant nothing and set nothing up on a cold object", async () => {
  using f = fixture();
  await f.issue();
  f.cold();
  const via = ["worker", "configured"] as const;
  const forged = { ...FORGED, ...bearer(INVENTED) };
  await refused(f, "no credential", {}, via, "AUTH_REQUIRED");
  await refused(f, "forged owner", FORGED, via, "AUTH_REQUIRED");
  await refused(f, "forged owner, bad token", forged, via, "AUTH_INVALID");
}, 30_000);

test("a credential lost while the body streams ends a raw write before any setup", async () => {
  for (const fault of ["revoked_at", "expires_at"])
    for (const route of ["claim", "renew", "release"]) {
      using f = fixture();
      const device = await f.issue();
      f.cold();
      const text = JSON.stringify({ ...defaults, requestId: "stream" });
      const seen = { lookups: 0, after: "" };
      // The fault lands when the second chunk is pulled: after the first check, before the second.
      const body = new ReadableStream({
        start: (c) => c.enqueue(new TextEncoder().encode(text.slice(0, 9))),
        pull(c) {
          seen.lookups = f.calls.filter((sql) => sql === TOKEN_LOOKUP).length;
          f.db.run(set(fault), [now, device.id]);
          seen.after = f.snapshot();
          c.enqueue(new TextEncoder().encode(text.slice(9)));
          c.close();
        },
      });
      const got = await f.raw(route, body, bearer(device.token));
      // The first check passed and the body was read; the fault is the only change since.
      const code = fault === "revoked_at" ? "AUTH_REVOKED" : "AUTH_EXPIRED";
      const done = [fault, route, seen.lookups, ...outcome(f, seen.after, got)];
      expect(done).toEqual([fault, route, 1, 401, code, [], true]);
    }
}, 60_000);

test("a holder read on a cold object returns the stored lease, or null, and sets nothing up", async () => {
  using f = fixture();
  const phone = await f.issue();
  await f.claim("issue:expired", phone);
  await f.claim("issue:done", phone);
  const done = { subject: "issue:done", requestId: "d" };
  expect((await f.write("release", done, phone.token)).status).toBe(200);
  f.clock.mockReturnValue(now + 10 * minute);
  await f.claim("issue:live", phone);
  const stored = (subject: string) => {
    const row = f.rows("state_leases").find((r) => r.subject === subject);
    return row === undefined
      ? null
      : (JSON.parse(String(row.body)) as LeaseRecord);
  };
  f.cold();
  const was = f.snapshot();
  const reads = [
    [bearer(phone.token), "direct"],
    [bearer(phone.token), "worker"],
    [FORGED, "direct"],
  ] as const;
  for (const [headers, via] of reads)
    for (const subject of ["expired", "done", "live", "none"]) {
      f.reopen();
      const route = `holder?subject=issue:${subject}`;
      const got = await f.raw(route, undefined, headers, via);
      const res = [subject, via, ...outcome(f, was, got, LEASE_READS)];
      const lease = stored(`issue:${subject}`);
      expect(res).toEqual([subject, via, 200, lease, [], true]);
    }
  // A missing subject is a client error, and a missing lease table is no lease.
  f.reopen();
  const bad = await f.raw("holder", undefined, bearer(phone.token));
  expect(outcome(f, was, bad)).toEqual([400, "INPUT_INVALID", [], true]);
  f.db.run("DROP TABLE state_leases");
  const bare = f.snapshot();
  for (const headers of [bearer(phone.token), FORGED]) {
    f.reopen();
    const got = await f.raw("holder?subject=issue:live", undefined, headers);
    expect(outcome(f, bare, got)).toEqual([200, null, [], true]);
  }
}, 30_000);

test("a cold object migrates once its token is accepted, then serves the lease journey and its replay", async () => {
  using f = fixture();
  const device = await f.issue();
  f.cold();
  const sent = [];
  for (const [route, id] of [
    ["claim", "c"],
    ["renew", "n"],
    ["release", "r"],
    ["release", "r"],
  ] as const) {
    const body = { ...defaults, requestId: id };
    sent.push(await f.raw(route, body, bearer(device.token), "worker"));
  }
  expect(sent.map((got) => got.status)).toEqual([200, 200, 200, 200]);
  expect(f.db.query(WATERMARK_SCHEMA).get()).not.toBeNull();
  expect(sent[0]?.body.value).toMatchObject({ generation: 1 });
  expect(sent[3]?.body).toEqual(sent[2]?.body);
  expect(f.snapshot()).toContain("domain_cloud_login");
}, 30_000);

// Table cases share the same valid history; only the final renewal and matching lease are forged.
for (const mode of ["whole", "paged"] as const)
  for (const state of ["future", "released", "expired"] as const)
    for (const limit of ["fits", "rows", "bytes", "event failure"] as const) {
      if (state !== "future" && limit !== "fits") continue;
      test(`${mode} restore: ${state} leases, ${limit}`, async () => {
        using source = fixture();
        const empty = (await source.send("dump")).body.value;
        expect((await source.send("restore", empty)).status).toBe(200);
        for (const subject of ["issue", "other"])
          for (const route of state === "released"
            ? ["claim", "renew", "release"]
            : ["claim", "renew"]) {
            const seeded = await source.write(
              route,
              { subject, requestId: `${route}-${subject}` },
              "owner",
            );
            expect(seeded.status).toBe(200);
          }
        if (state === "expired") source.clock.mockReturnValue(now + minute);
        const dump = (await source.send("dump")).body.value as Dump;
        if (state === "future") {
          for (const row of dump.tables.state_leases!) {
            const lease = JSON.parse(String(row.body)) as LeaseRecord;
            row.body = JSON.stringify({
              ...lease,
              expiresAt: "9999-01-01T00:00:00.000Z",
            });
          }
          for (const row of dump.tables.state_events!) {
            const event = JSON.parse(String(row.body)) as StateEvent;
            if (event.type.endsWith(":lease.renewed@1")) {
              row.body = JSON.stringify({
                ...event,
                data: {
                  ...(event.data as LeaseRecord),
                  expiresAt: "9999-01-01T00:00:00.000Z",
                },
              });
            }
          }
        }
        const storedBytes = Object.values(dump.tables)
          .flat()
          .flatMap(Object.values)
          .reduce<number>(
            (sum, value) => sum + Buffer.byteLength(String(value)),
            0,
          );
        using target = fixture({
          ...(limit === "rows"
            ? { DUMP_MAX_ROWS: dump.tables.state_events!.length }
            : {}),
          ...(limit === "bytes" ? { DUMP_MAX_BYTES: storedBytes } : {}),
        });
        if (state === "expired") target.clock.mockReturnValue(now + minute);
        if (limit === "event failure") target.failRestore();
        const first = {
          ...Object.fromEntries(Object.keys(dump.tables).map((t) => [t, []])),
          state_records: dump.tables.state_records!,
        };
        const pages =
          mode === "whole"
            ? [dump]
            : [first, { ...dump.tables, state_records: [] }].map(
                (tables, page) => ({
                  format: PAGE_FORMAT,
                  page,
                  last: page === 1,
                  next: page === 1 ? null : "next",
                  tables,
                }),
              );
        for (const [index, page] of pages.entries()) {
          const reply = await target.send("restore", page);
          const final = index === pages.length - 1;
          expect(reply.status).toBe(
            !final || limit === "fits"
              ? 200
              : limit === "event failure"
                ? 500
                : 413,
          );
          if (!final) {
            expect((await target.send("status")).body.value).toMatchObject({
              initialized: false,
            });
            expect(target.rows("state_leases")).toEqual([]);
          } else if (limit !== "fits") {
            if (limit !== "event failure")
              expect(reply.body.error?.code).toBe("RESTORE_TOO_LARGE");
            expect((await target.send("status")).body.value).toMatchObject({
              initialized: false,
            });
            for (const table of Object.keys(dump.tables))
              expect(target.rows(table)).toEqual([]);
          }
        }
        if (limit !== "fits") return;
        const restored = (await target.send("dump")).body.value as Dump;
        expect(
          await restoredTables(
            target.db,
            dump.tables,
            "p",
            state === "expired" ? now + minute : now,
          ),
        ).toEqual(
          releasedTables(
            dump.tables,
            new Date(state === "expired" ? now + minute : now).toISOString(),
          ),
        );
        for (const row of restored.tables.state_leases!) {
          const lease = JSON.parse(String(row.body)) as LeaseRecord;
          const other = restored.tables.state_leases!.find(
            (r) => r.subject !== row.subject,
          )!;
          const beforeOther = await target.lookup(String(other.subject));
          const claim = await target.write(
            "claim",
            {
              subject: lease.subject,
              holder: holder("phone", "fresh"),
              requestId: `fresh-${lease.subject}`,
            },
            "owner",
          );
          expect(claim.status).toBe(200);
          expect((claim.body.value as LeaseRecord).generation).toBe(
            Number(row.generation) + 1,
          );
          expect(await target.lookup(String(other.subject))).toEqual(
            beforeOther,
          );
        }
      }, 30_000);
    }

for (const mode of ["paged", "whole", "malformed"] as const)
  for (const checkpoint of mode === "malformed" ? [false] : [true, false])
    test(`staged ${mode} restore with checkpoint=${checkpoint}`, async () => {
      using source = fixture();
      const empty = (await source.send("dump")).body.value as Dump;
      expect((await source.send("restore", empty)).status).toBe(200);
      const baseline = await restoredTables(source.db, empty.tables, "p", now);
      expect((await source.write("claim", {}, "owner")).status).toBe(200);
      const dump = (await source.send("dump")).body.value as Dump;
      const tables = empty.tables;
      using target = fixture();
      const first = {
        format: PAGE_FORMAT,
        page: 0,
        last: false,
        next: "next",
        tables: dump.tables,
      };
      expect((await target.send("restore", first)).status).toBe(200);
      const marker = await target.storage.get("restore:next");
      expect(marker).toEqual({ next: 1, format: PAGE_FORMAT });
      for (const table of ["state_records", "state_events", "state_leases"])
        expect(target.rows(table).length).toBeGreaterThan(0);
      if (checkpoint)
        target.db.run(
          "INSERT INTO state_checkpoint_header(id,format_version,lineage,generation,covered_sequence,retention_policy_version,archive_through) VALUES (1, 1, 'lineage', 1, 20, 1, 20)",
        );
      target.reopen();
      const before = target.snapshot();
      const changes = target.db.query("SELECT total_changes() AS n");
      const revision = () =>
        target.rows("domain_cloud_export")[0]!.revision as number;
      const savedChanges = changes.get(),
        savedRevision = revision();
      const reply = await target.send(
        "restore",
        mode === "whole"
          ? empty
          : {
              ...first,
              page: 1,
              last: true,
              next: null,
              tables: mode === "malformed" ? {} : tables,
            },
      );
      expect(reply.status).toBe(checkpoint || mode === "malformed" ? 400 : 200);
      if (checkpoint) {
        expect(reply.body.error).toEqual({
          code: "INPUT_INVALID",
          message: "Checkpoint data requires a newer Forge",
          retry: "never",
        });
        expect(target.snapshot()).toBe(before);
        expect(changes.get()).toEqual(savedChanges);
      } else {
        expect(await target.storage.get("restore:next")).toBeUndefined();
        if (mode === "malformed") {
          expect(reply.body.error?.code).toBe("INPUT_INVALID");
          for (const table of Object.keys(dump.tables))
            expect(target.rows(table)).toEqual([]);
          expect(revision()).toBeGreaterThan(savedRevision);
        } else {
          expect(reply.body.value).toMatchObject({
            restored: Object.fromEntries(
              Object.keys(tables).map((t) => [t, 0]),
            ),
            ...(mode === "paged" ? { page: 1, done: true } : {}),
          });
          const sourceTables = mode === "whole" ? empty.tables : dump.tables;
          expect(
            await restoredTables(target.db, sourceTables, "p", now),
          ).toEqual(
            mode === "whole"
              ? baseline
              : releasedTables(dump.tables, new Date(now).toISOString()),
          );
        }
      }
      expect((await target.send("status")).body.value).toMatchObject({
        initialized: !checkpoint && mode !== "malformed",
      });
      if (checkpoint || mode === "malformed")
        expect(await target.lookup()).toBeNull();
    }, 30_000);

test("configured admin preparation works without OAuth configuration", async () => {
  for (const historical of [false, true]) {
    using f = fixture();
    const device = await f.issue();
    await f.claim("kept", device);
    for (const sql of PRE_WATERMARK) f.db.run(sql);
    if (historical) f.cold();
    f.reopen();
    const data = (await f.send("dump")).body.value;
    const preserved = () =>
      JSON.stringify([
        f.rows("domain_cloud_tokens").map((row) => {
          const copy = { ...row };
          if (historical) delete copy.approver;
          return copy;
        }),
        f.rows("domain_cloud_export"),
      ]);
    const kept = preserved();
    const auth = { authorization: "Bearer fixture-admin" };
    const was = f.snapshot();
    const pending = await f.raw("upgrade", undefined, auth, "configured");
    expect([
      pending.status,
      setupCalls(pending.calls),
      f.snapshot() === was,
    ]).toEqual([200, [], true]);
    expect(pending.body.value).toMatchObject({ ready: false, index: false });
    for (const outcome of ["upgraded", "already ready"]) {
      const got = await f.raw("upgrade", {}, auth, "configured");
      expect([got.status, got.body.value]).toEqual([
        200,
        { ready: true, index: true, pending: [], outcome },
      ]);
      if (outcome === "already ready")
        expect(setupCalls(got.calls)).toEqual([]);
    }
    expect((await f.send("dump")).body.value).toEqual(data);
    expect(preserved()).toBe(kept);
    expect(f.db.query(WATERMARK_SCHEMA).get()).not.toBeNull();
    const ready = f.snapshot();
    expect(
      (await f.raw("upgrade", undefined, auth, "configured")).body.value,
    ).toEqual({ ready: true, index: true, pending: [] });
    expect(f.snapshot()).toBe(ready);
    expect(
      f.rows("state_migrations").some((r) => r.id === WATERMARK_MIGRATION),
    ).toBe(true);
  }
}, 30_000);

test("upgrade refuses before setup and never provisions a cold target", async () => {
  for (const mode of [
    "cold",
    "unknown ledger",
    "pragma",
    "missing admin",
    "wrong admin",
    "wrong admin read",
    "shape",
    "method",
    "query",
    "large",
    "json",
  ]) {
    using f = fixture();
    if (mode !== "cold") {
      await f.issue();
      for (const sql of PRE_WATERMARK) f.db.run(sql);
    }
    if (mode === "unknown ledger")
      f.db.run("INSERT INTO state_migrations VALUES ('999_unknown')");
    if (mode === "pragma") f.db.run("UPDATE domain_cloud_pragma SET value=1");
    f.reopen();
    const was = f.snapshot();
    let reached = 0;
    const response = await createConfiguredWorker().fetch(
      new Request(
        `https://fixture.example/p/a/upgrade${mode === "query" ? "?x=1" : ""}`,
        {
          method:
            mode === "wrong admin read" || mode === "query"
              ? "GET"
              : mode === "method"
                ? "DELETE"
                : "POST",
          headers:
            mode === "missing admin"
              ? {}
              : {
                  authorization: `Bearer ${mode.startsWith("wrong admin") ? "wrong" : "fixture-admin"}`,
                },
          ...(mode === "wrong admin read" || mode === "query"
            ? {}
            : {
                body:
                  mode === "shape"
                    ? '{"extra":1}'
                    : mode === "large"
                      ? " ".repeat(10000)
                      : mode === "json"
                        ? "{"
                        : "{}",
              }),
        },
      ),
      {
        ADMIN_TOKEN: "fixture-admin",
        PROJECTS: {
          idFromName: (n) => n,
          get: () => {
            reached++;
            return new Project({ storage: f.storage });
          },
        },
      },
    );
    const expected =
      mode === "missing admin" || mode.startsWith("wrong admin")
        ? 401
        : ["cold", "unknown ledger", "pragma"].includes(mode)
          ? 409
          : 400;
    expect([mode, response.status, f.snapshot() === was]).toEqual([
      mode,
      expected,
      true,
    ]);
    if (!["cold", "unknown ledger", "pragma"].includes(mode))
      expect(reached).toBe(0);
  }
}, 30_000);

test("upgrade failures roll index, ledger and historical setup back, then retry on the same instance", async () => {
  for (const boundary of [WATERMARK_MIGRATION, "006_cloud_imported_receipts"]) {
    using f = fixture();
    await f.issue();
    for (const sql of [
      ...PRE_WATERMARK,
      "DELETE FROM state_migrations WHERE id='006_cloud_imported_receipts'",
      "DROP INDEX command_receipts_live",
    ])
      f.db.run(sql);
    f.db.run(
      "INSERT INTO domain_cloud_command_receipts VALUES ('historical', 'fingerprint', 'ok', '{}', 1, 2, 0)",
    );
    f.cold();
    const was = f.snapshot();
    let reached: unknown;
    f.failMigration((id) => {
      if (id !== boundary) return;
      const index = f.db.prepare(WATERMARK_SCHEMA);
      const exists = index.get() !== null;
      index.finalize();
      reached = [
        exists,
        f
          .rows("state_migrations")
          .some((row) => row.id === WATERMARK_MIGRATION),
        f.rows("domain_cloud_command_receipts")[0]?.imported,
      ];
      throw new Error("injected ledger failure");
    });
    const auth = { authorization: "Bearer fixture-admin" };
    expect((await f.raw("upgrade", {}, auth, "worker")).status).toBe(500);
    expect(reached).toEqual([
      true,
      boundary !== WATERMARK_MIGRATION,
      boundary === WATERMARK_MIGRATION ? 0 : 1,
    ]);
    expect(f.snapshot()).toBe(was);
    f.failMigration();
    const retry = await f.raw("upgrade", {}, auth, "worker");
    expect(f.rows("domain_cloud_command_receipts")[0]?.imported).toBe(1);
    expect([retry.status, retry.body.value]).toEqual([
      200,
      { ready: true, index: true, pending: [], outcome: "upgraded" },
    ]);
  }
}, 30_000);

test("whole and paged restore initialize the watermark index before visibility", async () => {
  for (const paged of [false, true]) {
    using source = fixture();
    using target = fixture();
    const device = await source.issue();
    await source.claim("restored", device);
    const dump = (await source.send(paged ? "dump?cursor=start" : "dump")).body
      .value;
    expect((await target.send("restore", dump)).status).toBe(200);
    expect(target.db.query(WATERMARK_SCHEMA).get()).not.toBeNull();
    expect((await target.send("upgrade")).body.value).toMatchObject({
      ready: true,
      index: true,
    });
  }
}, 30_000);
