import { expect, test, spyOn } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { createV3Host } from "../../cloud/src/serve-bridge.ts";
import * as local from "../../cloud/src/serve-device-login.ts";
import { makeDatabase } from "./support.ts";

const seal = "A".repeat(43);
const pair = generateKeyPairSync("ed25519");
const otherKey = generateKeyPairSync("ed25519");
const fields = {
  device: "d1",
  session: "s1",
  ttlMs: 60000,
  publicKey: pair.publicKey.export({ format: "jwk" }).x,
  name: "a".repeat(100),
  requester: "owner",
  agent: "agent",
  harness: "harness",
};
function fixture(enabled = true) {
  const db = makeDatabase();
  const host = createV3Host({
    env: enabled ? { FORGE_BINDING_PROJECTS: "p" } : {},
  });
  const post = (input: object, now = 1000) =>
    host.handler({
      project: "p",
      route: "devices",
      state: false,
      body: JSON.stringify(input),
      db,
      seal,
      auth: { kind: "admin" },
      now,
      method: "POST",
      search: "",
      presented: undefined,
    });
  const start = async () => {
    const reply = await post(fields);
    expect(reply.status).toBe(403);
    const { deviceCode } = reply.body as { deviceCode: string };
    const signature = sign(
      null,
      Buffer.from("forge/serve/device/v1:" + deviceCode),
      pair.privateKey,
    ).toString("base64url");
    return { ...fields, deviceCode, signature };
  };
  return {
    db,
    host,
    post,
    start,
    async [Symbol.asyncDispose]() {
      await host.close();
      db.close();
    },
  };
}
test("first device needs local approval even with admin and forged approver", async () => {
  await using f = fixture();
  for (const extra of [{}, { approver: "a".repeat(64) }]) {
    const reply = await f.post({ ...fields, ...extra });
    expect(reply.status).toBe(403);
    expect(reply.body).toMatchObject({
      ok: false,
      error: {
        code: "AUTH_FORBIDDEN",
        message:
          "The server owner must run forge serve device approve on the server.",
      },
    });
    expect(Object.keys(reply.body as object).sort()).toEqual([
      "deviceCode",
      "error",
      "ok",
    ]);
  }
});
test("disabled check keeps admin issuance", async () => {
  await using f = fixture(false);
  expect(
    (await f.post({ device: "d", session: "s", ttlMs: 60000 })).status,
  ).toBe(200);
});
test("exact local approval binds device and key once and displays safe details", async () => {
  await using f = fixture();
  const claim = await f.start();
  const [row] = local.pending(f.db, seal, 1000);
  expect(row).toMatchObject({
    name: fields.name,
    requester: fields.requester,
    session: fields.session,
    agent: fields.agent,
    harness: fields.harness,
    ttlMs: fields.ttlMs,
  });
  expect(row?.device).toBe("d1");
  expect(row?.fingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(() => local.approve(f.db, seal, row!.id.slice(1), 1000)).toThrow();
  expect((await f.post(claim)).status).toBe(403);
  local.approve(f.db, seal, row!.id, 1000);
  for (const change of [
    { device: "other" },
    {
      publicKey: otherKey.publicKey.export({ format: "jwk" }).x,
      signature: sign(
        null,
        Buffer.from("forge/serve/device/v1:" + claim.deviceCode),
        otherKey.privateKey,
      ).toString("base64url"),
    },
    { signature: "x" },
    { signature: claim.signature + "==" },
    { signature: "A".repeat(86) },
    { session: "other" },
    { agent: "other" },
    { harness: "other" },
    { name: "other" },
    { requester: "other" },
    { ttlMs: 120000 },
  ])
    expect((await f.post({ ...claim, ...change })).status).toBe(403);
  expect((await f.post({ ...claim, approver: "forged" })).status).toBe(200);
  expect(f.db.get("SELECT approver FROM cloud_v3_tokens")?.approver).toBeNull();
  expect((await f.post(claim)).status).toBe(403);
});
test("pending capacity and expiry apply before and after approval", async () => {
  await using f = fixture();
  const claim = await f.start();
  for (let i = 1; i < 16; i++) await f.start();
  expect((await f.post(fields)).status).toBe(429);
  f.db.exec(
    "CREATE TRIGGER no_write BEFORE INSERT ON serve_device_requests BEGIN SELECT RAISE(ABORT,'unexpected write'); END",
  );
  expect((await f.post(fields, 62000)).status).toBe(429);
  f.db.exec("DROP TRIGGER no_write");
  const rows = local.pending(f.db, seal, 1000);
  local.approve(f.db, seal, rows[0]!.id, 1000);
  expect(() => local.approve(f.db, seal, rows[1]!.id, 901000)).toThrow();
  expect((await f.post(claim, 901000)).status).toBe(403);
  expect(local.pending(f.db, seal, 901000)).toEqual([]);
  expect((await f.post(fields, 901000)).status).toBe(403);
});

test("local approval is recorded after challenge cleanup and only one concurrent claim wins", async () => {
  await using f = fixture();
  const claim = await f.start();
  const row = local.pending(f.db, seal, 1000)[0]!;
  local.approve(f.db, seal, row.id, 1000);
  const results = await Promise.all([f.post(claim), f.post(claim)]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 403]);
  await f.start();
  expect(
    f.db.get(
      "SELECT request_id,approver_kind,fingerprint FROM serve_device_approvals",
    ),
  ).toEqual({
    request_id: row.id,
    approver_kind: "local-server-command",
    fingerprint: row.fingerprint,
  });
});

test("enabling approval refuses older bearer tokens and live sync sessions", async () => {
  await using f = fixture(false);
  const host = createV3Host({ env: { FORGE_BINDING_PROJECTS: "p" } });
  try {
    const reply = await f.post({ device: "d", session: "s", ttlMs: 60000 });
    const { value } = reply.body as { value: { token: string; id: string } };
    await expect(
      host.tokens.authorize(f.db, seal, value.token, 1001, "p"),
    ).rejects.toThrow("server owner");
    expect(host.sync.tokenState(f.db, seal, value.id, 1001, "p")).toBe(
      "approval-required",
    );
  } finally {
    await host.close();
  }
});

test("denial frees a slot but cannot reset the sliding minute start limit", async () => {
  await using f = fixture();
  for (let i = 0; i < 16; i++) await f.start();
  const id = local.pending(f.db, seal, 1000)[0]!.id;
  expect(local.deny(f.db, seal, id, 1000)).toEqual({ denied: id });
  expect(local.pending(f.db, seal, 1000)).toHaveLength(15);
  expect((await f.post(fields, 60999)).status).toBe(429);
  expect((await f.post(fields, 61000)).status).toBe(403);
  expect(local.pending(f.db, seal, 61000)).toHaveLength(16);
  expect(() => local.deny(f.db, seal, id, 61000)).toThrow();
});

test("all six request labels reject controls, Unicode and overlength before queuing", async () => {
  await using f = fixture();
  for (const field of [
    "device",
    "name",
    "requester",
    "session",
    "agent",
    "harness",
  ])
    for (const value of [
      "a\n\x1b" + "b".repeat(300),
      "c\r\u202e",
      "a".repeat(101),
      "a\n",
      "é",
      "a\x7f",
    ]) {
      await expect(f.post({ ...fields, [field]: value })).rejects.toThrow(
        "printable ASCII",
      );
    }
  expect(local.pending(f.db, seal, 1000)).toEqual([]);
});
test("approval displays and retains all request labels and lifetime", async () => {
  await using f = fixture();
  await f.start();
  const row = local.pending(f.db, seal, 1000)[0]!;
  const result = local.approve(f.db, seal, row.id, 1000);
  expect(result).toMatchObject({
    ...row,
    session: "s1",
    agent: "agent",
    harness: "harness",
    ttlMs: 60000,
  });
  expect(
    JSON.parse(
      String(f.db.get("SELECT data FROM serve_approval_details")?.data),
    ),
  ).toEqual(result);
});

test("failed token storage rolls back approval and root preparation for retry", async () => {
  await using f = fixture();
  const claim = await f.start();
  local.approve(f.db, seal, local.pending(f.db, seal, 1000)[0]!.id, 1000);
  f.db.exec("CREATE TABLE serve_token_approvals(broken TEXT)");
  await expect(f.post(claim)).rejects.toThrow();
  f.db.exec("DROP TABLE serve_token_approvals");
  expect(f.host.sync.info(f.db, seal)).toBeUndefined();
  expect((await f.post(claim)).status).toBe(200);
});
test("token capacity refuses a start before creating a request", async () => {
  await using f = fixture();
  for (let i = 0; i < 64; i++)
    await f.host.tokens.issue(
      f.db,
      seal,
      { device: "d" + i, session: "s", ttlMs: 60000 },
      1000,
    );
  await expect(f.start()).rejects.toThrow("64 device tokens");
  expect(local.pending(f.db, seal, 1000)).toEqual([]);
});

test("bad keys, expired codes and full queues give distinct refusals without approval prompts", async () => {
  await using f = fixture();
  for (const publicKey of [undefined, "bad", "!"]) {
    const reply = await f.post({ ...fields, publicKey });
    expect(reply.body).toMatchObject({ error: { code: "DEVICE_KEY_INVALID" } });
  }
  const claim = await f.start();
  for (let i = 1; i < 16; i++) await f.start();
  expect((await f.post(fields)).body).toMatchObject({
    error: { code: "DEVICE_QUEUE_FULL" },
  });
  expect((await f.post(claim, 901000)).body).toMatchObject({
    error: { code: "DEVICE_CODE_INVALID" },
  });
  expect((await f.post({ ...claim, deviceCode: "bad" })).body).toMatchObject({
    error: { code: "DEVICE_CODE_INVALID" },
  });
});
test("altering approval history invalidates a linked token", async () => {
  await using f = fixture();
  const claim = await f.start();
  local.approve(f.db, seal, local.pending(f.db, seal, 1000)[0]!.id, 1000);
  const { value } = (await f.post(claim)).body as { value: { token: string } };
  await f.host.tokens.authorize(f.db, seal, value.token, 1001, "p");
  f.db.run("UPDATE serve_approval_details SET data='{}'");
  await expect(
    f.host.tokens.authorize(f.db, seal, value.token, 1001, "p"),
  ).rejects.toThrow("server owner");
});
test("altering a request seal refuses listing", async () => {
  await using f = fixture();
  await f.start();
  f.db.run("UPDATE serve_device_requests SET mac=?", ["0".repeat(64)]);
  expect(() => local.pending(f.db, seal, 1000)).toThrow(
    "Invalid device request store",
  );
  f.db.run("UPDATE serve_device_requests SET mac=zeroblob(64)");
  expect(() => local.pending(f.db, seal, 1000)).toThrow(
    "Invalid device request store",
  );
});

test("serve guides and help explain stored policy, old tokens and copied bearer access", async () => {
  for (const path of [
    "../../src/blocks/serve/README.md",
    "../../docs/serve.md",
    "../../src/blocks/serve/docs.json",
  ]) {
    const text = (
      await Bun.file(new URL(path, import.meta.url)).text()
    ).replace(/\s+/g, " ");
    for (const phrase of [
      "internet",
      "FORGE_BINDING_PROJECTS",
      "forge serve binding disable",
      "existing tokens",
      "at issuance",
      "copied token gives full access until it expires or is revoked",
    ])
      expect(text).toContain(phrase);
  }
});

test("failure inserting the first token after root creation permits retry", async () => {
  await using f = fixture();
  const claim = await f.start();
  local.approve(f.db, seal, local.pending(f.db, seal, 1000)[0]!.id, 1000);
  const run = f.db.run.bind(f.db);
  f.db.run = (sql, args) => {
    if (sql.includes("INSERT INTO cloud_v3_tokens"))
      throw new Error("token insert failed");
    return run(sql, args);
  };
  await expect(f.post(claim)).rejects.toThrow("token insert failed");
  f.db.run = run;
  expect(f.host.sync.info(f.db, seal)).toBeUndefined();
  const other = createV3Host({ env: { FORGE_BINDING_PROJECTS: "p" } });
  const db = { ...f.db };
  try {
    const base = {
      project: "p",
      state: false,
      db,
      seal,
      now: 1000,
      method: "POST",
      search: "",
    };
    const issued = await other.handler({
      ...base,
      route: "devices",
      body: JSON.stringify(claim),
      auth: { kind: "admin" },
      presented: undefined,
    });
    expect(issued.status).toBe(200);
    const { value } = issued.body as { value: { token: string } };
    const auth = await other.tokens.authorize(db, seal, value.token, 1001, "p");
    const created = await other.handler({
      ...base,
      route: "command",
      auth: { kind: "device", ...auth },
      presented: value.token,
      body: JSON.stringify({
        requestId: "after-rollback",
        op: "issue.create",
        input: { title: "After rollback" },
        context: { actor: { kind: "agent", id: "agent-1" } },
      }),
    });
    expect(created.status).toBe(200);
    const info = other.sync.info(db, seal)!;
    expect(info.head).toBeGreaterThan(0);
    expect(f.host.sync.info(f.db, seal)).toEqual(info);
    expect(
      f.host.sync.catchUp(f.db, seal, "p", { epoch: info.epoch, head: 0 }),
    ).toMatchObject({
      kind: "changed",
      issues: [(created.body as { result: { id: string } }).result.id],
    });
  } finally {
    await other.close();
  }
});

test("each supplied label is nonempty and has no outer spaces", async () => {
  await using f = fixture();
  for (const field of [
    "device",
    "session",
    "agent",
    "harness",
    "name",
    "requester",
  ])
    for (const value of ["", " ", " a", "a "])
      await expect(f.post({ ...fields, [field]: value })).rejects.toThrow();
  expect(local.pending(f.db, seal, 1000)).toEqual([]);
});

test("noncanonical public key encoding is refused before queuing", async () => {
  await using f = fixture();
  const publicKey = fields.publicKey!.slice(0, -1) + "B";
  expect((await f.post({ ...fields, publicKey })).body).toMatchObject({
    error: { code: "DEVICE_KEY_INVALID" },
  });
  expect(local.pending(f.db, seal, 1000)).toEqual([]);
});

test("only one concurrent approval succeeds and approval is final", async () => {
  await using f = fixture();
  await f.start();
  const id = local.pending(f.db, seal, 1000)[0]!.id;
  const approve = () => local.approve(f.db, seal, id, 1000);
  const results = await Promise.allSettled([
    Promise.resolve().then(approve),
    Promise.resolve().then(approve),
  ]);
  expect(results.map((r) => r.status).sort()).toEqual([
    "fulfilled",
    "rejected",
  ]);
  expect(approve).toThrow("pending");
  expect(() => local.deny(f.db, seal, id, 1000)).toThrow("pending");
});

for (const sql of [
  "UPDATE serve_token_approvals SET mac='broken'",
  "UPDATE serve_device_approvals SET device='other'",
  "UPDATE serve_device_approvals SET approved_at=42",
  "UPDATE serve_device_approvals SET fingerprint='other'",
  "UPDATE serve_device_approvals SET approver_kind='hosted'",
  "DELETE FROM serve_approval_details",
  "DELETE FROM serve_device_approvals",
  "DROP TABLE serve_device_approvals",
  "DROP TABLE serve_approval_details",
  "DROP TABLE serve_approval_seals",
  "DROP TABLE serve_token_approvals",
]) {
  test("normal approval refusal after " + sql, async () => {
    await using f = fixture();
    const claim = await f.start();
    local.approve(f.db, seal, local.pending(f.db, seal, 1000)[0]!.id, 1000);
    const { value } = (await f.post(claim)).body as {
      value: { id: string; token: string };
    };
    expect(local.hasApproval(f.db, seal, value.id)).toBeTrue();
    f.db.exec(sql);
    await expect(
      f.host.tokens.authorize(f.db, seal, value.token, 1001, "p"),
    ).rejects.toThrow("server owner");
    expect(f.host.sync.tokenState(f.db, seal, value.id, 1001, "p")).toBe(
      "approval-required",
    );
  });
}

test("history is checked at redemption before issuing a token", async () => {
  await using f = fixture();
  const claim = await f.start();
  local.approve(f.db, seal, local.pending(f.db, seal, 1000)[0]!.id, 1000);
  f.db.exec("UPDATE serve_approval_details SET data='{}'");
  expect(await f.post(claim)).toMatchObject({
    status: 403,
    body: { error: { code: "DEVICE_CODE_INVALID" } },
  });
});

test("a signed claim and copied approval records are project specific", async () => {
  await using f = fixture();
  const claim = await f.start();
  local.approve(f.db, seal, local.pending(f.db, seal, 1000)[0]!.id, 1000);
  const redeem = await local.requireLocalApproval(
    f.db,
    seal,
    "elsewhere",
    claim,
    1000,
  );
  if (typeof redeem !== "function")
    throw new Error("expected verified signature");
  expect(() => redeem("token")).toThrow("Invalid or expired");
  const { value } = (await f.post(claim)).body as { value: { id: string } };
  await using other = fixture();
  for (const name of [
    "serve_token_approvals",
    "serve_device_approvals",
    "serve_approval_details",
    "serve_approval_seals",
  ]) {
    const schema = f.db.get("SELECT sql FROM sqlite_schema WHERE name=?", [
      name,
    ]);
    other.db.exec(String(schema?.sql));
    const row = f.db.get("SELECT * FROM " + name)!;
    const values = Object.values(row);
    other.db.run(
      "INSERT INTO " +
        name +
        " VALUES(" +
        values.map(() => "?").join(",") +
        ")",
      values,
    );
  }
  expect(local.hasApproval(other.db, seal, value.id)).toBeTrue();
  expect(local.hasApproval(other.db, "B".repeat(43), value.id)).toBeFalse();
});

test("a verifier exception is a normal wrong-code refusal", async () => {
  await using f = fixture();
  const claim = await f.start();
  const cryptoModule = await import("node:crypto");
  const verify = spyOn(cryptoModule, "verify").mockImplementation(() => {
    throw new Error("key rejected by verifier");
  });
  try {
    expect(await f.post(claim)).toMatchObject({
      status: 403,
      body: { error: { code: "DEVICE_CODE_INVALID" } },
    });
    expect(verify).toHaveBeenCalledTimes(1);
  } finally {
    verify.mockRestore();
  }
});

test("normal approval refusal after copying history under another request id", async () => {
  await using f = fixture();
  const claim = await f.start();
  const first = local.pending(f.db, seal, 1000)[0]!.id;
  local.approve(f.db, seal, first, 1000);
  const { value } = (await f.post(claim)).body as { value: { id: string } };
  await f.start();
  const second = local.pending(f.db, seal, 1000)[0]!.id;
  local.approve(f.db, seal, second, 1000);
  for (const table of [
    "serve_approval_details",
    "serve_approval_seals",
    "serve_device_approvals",
  ]) {
    f.db.run("DELETE FROM " + table + " WHERE request_id=?", [first]);
    f.db.run("UPDATE " + table + " SET request_id=? WHERE request_id=?", [
      first,
      second,
    ]);
  }
  expect(local.hasApproval(f.db, seal, value.id)).toBeFalse();
});
