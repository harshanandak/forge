import { afterEach, expect, test } from "bun:test";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addPending,
  approve,
  deny,
  hasApproval,
  linkApproval,
  pending,
} from "../../cloud/src/serve-approvals.ts";
import {
  createV3Host,
  prepareServeToken,
} from "../../cloud/src/serve-bridge.ts";
import {
  deviceLoginMessage,
  redeemDevice,
  requestDevice,
} from "../../cloud/src/serve-device-requests.ts";
import { V3_TOKENS } from "../../cloud/src/v3-store.ts";
import { openDatabaseAt } from "../../src/assembly/serve/commands.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { makeDatabase } from "./support.ts";

type Db = SqlDatabase & { close(): void };
const seal = randomBytes(32).toString("hex");
const project = "proj";
const minute = 60_000;
const day = 24 * 60 * minute;
const start = Date.now() - 30 * day;
const labels = {
  device: "phone\u200b",
  name: "My phone",
  requester: "owner",
  session: "s1",
  agent: "agent-1",
  harness: "cli",
  ttlMs: 60 * minute,
};
const refused = {
  name: "ForgeFailure",
  message: "INPUT_INVALID: Device request unavailable",
  error: {
    code: "INPUT_INVALID",
    message: "Device request unavailable",
    retry: "never",
  },
};
const host = createV3Host();
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const undo of cleanup.splice(0).reverse()) undo();
});

const filePath = () => {
  const dir = mkdtempSync(join(tmpdir(), "device-request-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "db.sqlite");
  writeFileSync(path, "");
  return path;
};
const openFile = async (path: string) => {
  const db = await openDatabaseAt(path);
  cleanup.push(() => db.close());
  return db;
};
const databases = {
  "test database": () => {
    const db = makeDatabase();
    cleanup.push(() => db.close());
    return Promise.resolve<Db>(db);
  },
  "production file": () => openFile(filePath()),
};

const newKey = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKey: String(publicKey.export({ format: "jwk" }).x),
    privateKey,
  };
};
const key = newKey();
const proof = (
  id: string,
  by: { publicKey: string; privateKey: KeyObject } = key,
  on = project,
) => ({
  id,
  publicKey: by.publicKey,
  signature: sign(
    null,
    deviceLoginMessage(on, id, by.publicKey),
    by.privateKey,
  ).toString("base64url"),
});
const ask = (db: Db, now = start, extra: object = {}) =>
  requestDevice(
    db,
    seal,
    project,
    { publicKey: key.publicKey, ...labels, ...extra },
    now,
  );
const redeem = (db: Db, input: unknown, now = start + 2, on = project) =>
  redeemDevice(db, seal, on, input, now, () => prepareServeToken(db, seal));
const approved = (db: Db, now = start) => {
  const { id } = ask(db, now);
  approve(db, seal, id, now + 1);
  return id;
};
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const hasTable = (db: Db, name: string) =>
  db.get("SELECT 1 AS n FROM sqlite_schema WHERE name=?", [name]) !== undefined;
const tokenCount = (db: Db) =>
  hasTable(db, V3_TOKENS)
    ? Number(db.get(`SELECT count(*) AS n FROM ${V3_TOKENS}`)?.n)
    : 0;
const history = (db: Db) =>
  JSON.parse(String(db.get("SELECT data FROM serve_approvals")?.data)) as [
    string,
    Record<string, unknown>,
  ][];
const entryOf = (db: Db, id: string) =>
  history(db).find(([key]) => key === id)?.[1];
const failure = async (action: () => unknown) => {
  try {
    await action();
  } catch (error) {
    const { name, message } = error as Error;
    return { name, message, error: (error as { error?: unknown }).error };
  }
  throw Error("Expected a refusal");
};
const call = (db: Db, route: string, body: object) =>
  host.handler({
    project,
    route,
    state: false,
    body: JSON.stringify(body),
    db,
    seal,
    auth: { kind: "admin" },
    now: start + 5,
    method: "POST",
    search: "",
    presented: undefined,
  });
const blockApprovalWrites = (db: Db) =>
  db.exec(
    "CREATE TRIGGER stop_link BEFORE INSERT ON serve_approvals BEGIN SELECT RAISE(ABORT,'link stopped'); END",
  );

for (const [kind, open] of Object.entries(databases)) {
  const check = (name: string, body: (db: Db) => Promise<void>) =>
    test(`${name} (${kind})`, async () => body(await open()), 10_000);

  check("an approved device gets one working token", async (db) => {
    const { id, expiresAt } = ask(db);
    expect(id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(expiresAt).toBe(start + 10 * minute);
    expect(pending(db, seal, start)[0]?.fingerprint).toBe(
      createHash("sha256")
        .update(Buffer.from(key.publicKey, "base64url"))
        .digest("hex"),
    );
    approve(db, seal, id, start + 1);
    const { token, id: tokenId } = await redeem(db, proof(id));
    expect(
      await host.tokens.authorize(db, seal, token, start + 3),
    ).toMatchObject({
      tokenId,
      device: labels.device,
      session: labels.session,
      expiresAt: start + 2 + labels.ttlMs,
    });
    expect(
      db.get(`SELECT device,session,agent,harness FROM ${V3_TOKENS}`),
    ).toEqual({
      device: labels.device,
      session: labels.session,
      agent: labels.agent,
      harness: labels.harness,
    });
    const { device, fingerprint } = entryOf(db, id) as Record<string, string>;
    expect(
      hasApproval(db, seal, token, {
        device: device!,
        fingerprint: fingerprint!,
        project,
      }),
    ).toBe(true);
  });

  check(
    "a link stores the token row's hash, not the full token's",
    async (db) => {
      const id = approved(db);
      const { token } = await redeem(db, proof(id));
      const linked = entryOf(db, id)?.tokenHash;
      expect(linked).toBe(db.get(`SELECT hash FROM ${V3_TOKENS}`)?.hash);
      expect(linked).toBe(sha(token.split(".")[1]!));
      expect(linked).not.toBe(sha(token));
    },
  );

  check("every refusal to redeem is identical", async (db) => {
    const waiting = ask(db).id;
    const denied = ask(db).id;
    deny(db, seal, denied, start + 1);
    const used = approved(db);
    await redeem(db, proof(used));
    const ready = approved(db);
    const good = proof(ready);
    const stranger = newKey();
    const cases: Record<string, () => Promise<unknown>> = {
      unknown: () => redeem(db, proof(randomBytes(32).toString("base64url"))),
      pending: () => redeem(db, proof(waiting)),
      denied: () => redeem(db, proof(denied)),
      expired: () => redeem(db, good, start + 10 * minute),
      used: () => redeem(db, proof(used)),
      "wrong project": () =>
        redeem(db, proof(ready, key, "other"), start + 2, "other"),
      "signed for another project": () =>
        redeem(db, proof(ready, key, "other")),
      "wrong key": () => redeem(db, proof(ready, stranger)),
      "borrowed public key": () =>
        redeem(db, { ...proof(ready, stranger), publicKey: key.publicKey }),
      "signature for another id": () =>
        redeem(db, { ...good, signature: proof(waiting).signature }),
      "malformed signature": () => redeem(db, { ...good, signature: "x" }),
      "extra field": () => redeem(db, { ...good, device: "other" }),
      "missing field": () => redeem(db, { id: ready }),
      "not an object": () => redeem(db, null),
    };
    for (const [name, attempt] of Object.entries(cases))
      expect([name, await failure(attempt)]).toEqual([name, refused]);
    expect(tokenCount(db)).toBe(1);
    await redeem(db, good);
    expect(tokenCount(db)).toBe(2);
  });

  check("a failed link leaves no token and the approval usable", async (db) => {
    const id = approved(db);
    blockApprovalWrites(db);
    expect((await failure(() => redeem(db, proof(id)))).message).toContain(
      "link stopped",
    );
    expect(tokenCount(db)).toBe(0);
    db.exec("DROP TRIGGER stop_link");
    await redeem(db, proof(id));
    expect(tokenCount(db)).toBe(1);
  });

  check("a failed issue leaves no link", async (db) => {
    const id = approved(db);
    const attempt = () =>
      redeemDevice(db, seal, project, proof(id), start + 2, async () => {
        const insert = await prepareServeToken(db, seal);
        return (input, now) => {
          insert(input, now);
          throw Error("issue stopped");
        };
      });
    expect((await failure(attempt)).message).toBe("issue stopped");
    expect(tokenCount(db)).toBe(0);
    expect(entryOf(db, id)?.tokenHash).toBeNull();
  });

  check(
    "an approval removed while the secret is prepared is refused",
    async (db) => {
      const id = approved(db);
      const attempt = () =>
        redeemDevice(db, seal, project, proof(id), start + 2, async () => {
          const insert = await prepareServeToken(db, seal);
          db.exec("DROP TABLE serve_approvals");
          return insert;
        });
      expect(await failure(attempt)).toEqual(refused);
      expect(tokenCount(db)).toBe(0);
    },
  );

  check("16 waiting requests free up after one expiry window", async (db) => {
    for (let i = 0; i < 16; i++) ask(db);
    expect(await failure(() => ask(db, start + 10 * minute - 1))).toEqual(
      refused,
    );
    for (let i = 0; i < 16; i++) ask(db, start + 10 * minute);
    expect(history(db)).toHaveLength(16);
  });

  check("revoking a token retires its approval", async (db) => {
    const ids = [approved(db), approved(db)] as const;
    const first = await redeem(db, proof(ids[0]));
    const second = await redeem(db, proof(ids[1]));
    host.tokens.revoke(db, seal, first.id, start + 4);
    expect(entryOf(db, ids[0])?.status).toBe("denied");
    expect(entryOf(db, ids[1])?.status).toBe("approved");
    expect((await call(db, "revoke", { id: second.id })).status).toBe(200);
    expect(entryOf(db, ids[1])?.status).toBe("denied");
    for (const id of ids)
      expect(await failure(() => redeem(db, proof(id), start + 6))).toEqual(
        refused,
      );
    expect(tokenCount(db)).toBe(2);
  });

  check("a revoke that can't retire the approval is undone", async (db) => {
    const id = approved(db);
    const issued = await redeem(db, proof(id));
    blockApprovalWrites(db);
    expect(() => host.tokens.revoke(db, seal, issued.id, start + 4)).toThrow(
      "link stopped",
    );
    expect(
      db.get(`SELECT revoked_at FROM ${V3_TOKENS}`)?.revoked_at,
    ).toBeNull();
  });

  check("revoking by approver retires linked approvals", async (db) => {
    const approver = "a".repeat(64);
    const reply = await call(db, "devices", {
      device: "d",
      session: "s",
      ttlMs: minute,
      approver,
    });
    const { token } = (reply.body as { value: { token: string } }).value;
    const id = approved(db);
    const entry = entryOf(db, id) as unknown as Parameters<
      typeof linkApproval
    >[5];
    linkApproval(db, seal, token, id, start + 5, entry);
    expect((await call(db, "revoke", { approver })).status).toBe(200);
    expect(entryOf(db, id)?.status).toBe("denied");
  });

  check("revoking without approvals touches no approval table", async (db) => {
    const writes: string[] = [];
    const watched: Db = {
      ...db,
      run: (sql, params) => (writes.push(sql), db.run(sql, params)),
    };
    const issued = await host.tokens.issue(watched, seal, labels, start);
    const schema = () => db.all("SELECT type,name,sql FROM sqlite_schema");
    const before = schema();
    writes.length = 0;
    host.tokens.revoke(watched, seal, issued.id, start + 1);
    expect(writes).toEqual([
      `UPDATE ${V3_TOKENS} SET revoked_at=?, mac=? WHERE id=? AND revoked_at IS NULL`,
    ]);
    expect(schema()).toEqual(before);
    expect(hasTable(db, "serve_approvals")).toBe(false);
  });

  const purgeAt = start + labels.ttlMs + 7 * day + minute;
  check(
    "issuing purges old tokens together with their approvals",
    async (db) => {
      const id = approved(db);
      await redeem(db, proof(id));
      blockApprovalWrites(db);
      const issue = () => host.tokens.issue(db, seal, labels, purgeAt);
      expect((await failure(issue)).message).toContain("link stopped");
      expect(tokenCount(db)).toBe(1);
      db.exec("DROP TRIGGER stop_link");
      await issue();
      expect(tokenCount(db)).toBe(1);
      expect(history(db)).toEqual([]);
    },
  );

  check("maintenance purges old tokens with their approvals", async (db) => {
    const id = approved(db);
    await redeem(db, proof(id));
    await host.checkpoint(db, seal);
    expect(tokenCount(db)).toBe(0);
    expect(history(db)).toEqual([]);
  });
}

test("two connections redeeming at once get one token", async () => {
  const path = filePath();
  const first = await openFile(path);
  const second = await openFile(path);
  const input = proof(approved(first));
  const results = await Promise.allSettled([
    redeem(first, input),
    redeem(second, input),
  ]);
  expect(results.map(({ status }) => status).sort()).toEqual([
    "fulfilled",
    "rejected",
  ]);
  expect(tokenCount(first)).toBe(1);
  expect(await failure(() => redeem(second, input))).toEqual(refused);
}, 10_000);

test("a bad signature is refused before the database or issuer is used", async () => {
  const untouchable = new Proxy({} as Db, {
    get: () => {
      throw Error("database used");
    },
  });
  const input = {
    ...proof(randomBytes(32).toString("base64url")),
    signature: randomBytes(64).toString("base64url"),
  };
  const attempt = () =>
    redeemDevice(untouchable, seal, project, input, start, () => {
      throw Error("issuer used");
    });
  expect(await failure(attempt)).toEqual(refused);
}, 5000);

test("the signed message is fixed and keeps its fields apart", () => {
  expect(deviceLoginMessage("p", "i", "k").toString()).toBe(
    '["forge/serve/device-login/v1","p","i","k"]',
  );
  expect(deviceLoginMessage('a","b', "c", "k")).not.toEqual(
    deviceLoginMessage("a", 'b","c', "k"),
  );
}, 5000);

for (const [name, extra] of Object.entries({
  "chosen expiry": { expiresAt: start + day },
  "chosen id": { id: "mine" },
  "chosen project": { project: "other" },
  "lifetime over 7 days": { ttlMs: 7 * day + 1 },
  "zero lifetime": { ttlMs: 0 },
  "fractional lifetime": { ttlMs: 1.5 },
  "text lifetime": { ttlMs: "60000" },
  "reserved device": { device: "oauth-owner:x" },
  "empty name": { name: "" },
  "oversized name": { name: "x".repeat(513) },
  "session too long to issue": { session: "x".repeat(201) },
  "numeric agent": { agent: 1 },
  "missing requester": { requester: undefined },
  "padded key": { publicKey: `${key.publicKey}=` },
  "short key": { publicKey: key.publicKey.slice(1) },
  "non-canonical key": { publicKey: `${"A".repeat(42)}B` },
}))
  test(`a request with ${name} is refused and stores nothing`, async () => {
    const db = await databases["test database"]();
    expect(await failure(() => ask(db, start, extra))).toMatchObject({
      error: { code: "INPUT_INVALID" },
    });
    expect(hasTable(db, "serve_approvals")).toBe(false);
  }, 5000);

test("a 7-day lifetime and absent agent labels are accepted", async () => {
  const db = await databases["test database"]();
  const { id } = ask(db, start, {
    ttlMs: 7 * day,
    agent: undefined,
    harness: undefined,
  });
  expect(entryOf(db, id)).toMatchObject({
    ttlMs: 7 * day,
    agent: null,
    harness: null,
  });
}, 5000);

test("an approval for another device label can't be linked", async () => {
  const db = await databases["test database"]();
  addPending(
    db,
    seal,
    { ...labels, id: "x", fingerprint: "f", project, expiresAt: start + 9 },
    start,
  );
  approve(db, seal, "x", start);
  const link = () =>
    linkApproval(db, seal, "fct_a.b", "x", start, {
      device: "other",
      fingerprint: "f",
      project,
    });
  expect(await failure(link)).toEqual(refused);
}, 5000);
