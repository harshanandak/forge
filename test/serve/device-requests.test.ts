import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addPending,
  approve,
  deny,
  rotateApproval,
  hasApproval,
  linkApproval,
  pending,
} from "../../cloud/src/serve-approvals.ts";
import {
  createV3Host,
  handleDeviceRequest,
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
const renewableProof = (
  id: string,
  by: { publicKey: string; privateKey: KeyObject } = key,
  on = project,
) => ({
  id,
  publicKey: by.publicKey,
  signature: sign(
    null,
    Buffer.from(
      JSON.stringify([
        "forge/serve/device-login-renewable/v1",
        on,
        id,
        by.publicKey,
      ]),
    ),
    by.privateKey,
  ).toString("base64url"),
  renewable: true,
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
const accept = (db: Db, id: string, now: number) =>
  approve(db, seal, id, String(entryOf(db, id)?.fingerprint), now);
const approved = (db: Db, now = start) => {
  const { id } = ask(db, now);
  accept(db, id, now + 1);
  return id;
};
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const hasTable = (db: Db, name: string) =>
  db.get("SELECT 1 AS n FROM sqlite_schema WHERE name=?", [name]) !== undefined;
const tokenCount = (db: Db) =>
  hasTable(db, V3_TOKENS)
    ? Number(db.get(`SELECT count(*) AS n FROM ${V3_TOKENS}`)?.n)
    : 0;
const renewalCount = (db: Db) =>
  hasTable(db, "serve_renewals")
    ? Number(db.get("SELECT count(*) AS n FROM serve_renewals")?.n)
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
const call = (db: Db, route: string, body: object, now = start + 5) =>
  host.handler({
    project,
    route,
    state: false,
    body: JSON.stringify(body),
    db,
    seal,
    auth: { kind: "admin" },
    now,
    method: "POST",
    search: "",
    presented: undefined,
  });
const schemaOf = (db: Db) =>
  db.all("SELECT type,name,sql FROM sqlite_schema ORDER BY name");
const command = async (
  db: Db,
  issued: { id: string; token: string },
  now: number,
  op: string,
  input: object,
) => {
  const { status } = await host.handler({
    project,
    route: "command",
    state: false,
    body: JSON.stringify({
      requestId: op,
      op,
      input,
      context: {
        actor: { kind: "agent", id: "agent-1" },
        session: { id: labels.session },
      },
    }),
    db,
    seal,
    auth: {
      kind: "device",
      tokenId: issued.id,
      device: labels.device,
      session: labels.session,
      expiresAt: now + minute,
    },
    now,
    method: "POST",
    search: "",
    presented: issued.token,
  });
  expect([op, status]).toEqual([op, 200]);
};
const damages = {
  "a bad signature":
    "UPDATE serve_approvals SET signature=replace(hex(zeroblob(32)),'0','a')",
  "unreadable data": "UPDATE serve_approvals SET data=x'ff00'",
  "a deleted row": "DELETE FROM serve_approvals",
  "wrong columns":
    "DROP TABLE serve_approvals; CREATE TABLE serve_approvals(other TEXT); INSERT INTO serve_approvals VALUES('x')",
  "huge integers":
    "DROP TABLE serve_approvals; CREATE TABLE serve_approvals(data,signature); INSERT INTO serve_approvals VALUES(9223372036854775807,1)",
  "an extra required column":
    "ALTER TABLE serve_approvals ADD COLUMN extra TEXT NOT NULL DEFAULT 'x'",
  "a view in its place":
    "ALTER TABLE serve_approvals RENAME TO kept; CREATE VIEW serve_approvals AS SELECT * FROM kept",
};
const approvalRows = (db: Db) => {
  const columns = db
    .all("SELECT name FROM pragma_table_info('serve_approvals')")
    .map(({ name }) => "quote(" + String(name) + ")");
  return db.all("SELECT " + columns.join(",") + " FROM serve_approvals");
};
const logged = async (action: () => unknown) => {
  const spies = (["error", "log", "warn"] as const).map((name) =>
    spyOn(console, name).mockImplementation(() => undefined),
  );
  try {
    await action();
    return spies
      .flatMap((spy) => spy.mock.calls.map((line) => line.join(" ")))
      .filter((line) => !line.startsWith('{"event":"forge.v3.maintenance"'));
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
};
const damageLine = '{"event":"serve_approvals_damaged","code":"UNAVAILABLE"}';
const prime = 2n ** 255n - 19n;
const encodeY = (y: bigint, signBit = 0) => {
  const bytes = Buffer.from(y.toString(16).padStart(64, "0"), "hex").reverse();
  bytes[31]! |= signBit << 7;
  return bytes.toString("base64url");
};
const orderEight =
  0x7a03ac9277fdc74ec6cc392cfa53202a0f67100d760b3cba4fd84d3d706a17c7n;
const weakKeys = Object.entries({
  "order 1": 1n,
  "order 2": prime - 1n,
  "order 4": 0n,
  "order 8": orderEight,
  "the other order 8": prime - orderEight,
  "order 4 written as the prime": prime,
  "order 1 written above the prime": prime + 1n,
}).flatMap(([name, y]) => [
  [name, encodeY(y)] as const,
  [name + " with the sign bit", encodeY(y, 1)] as const,
]);
const forgery = Buffer.concat([Buffer.from([1]), Buffer.alloc(63)]);
const forgeableId = (publicKey: string) => {
  const weak = createPublicKey({
    format: "jwk",
    key: { kty: "OKP", crv: "Ed25519", x: publicKey },
  });
  for (let i = 0; i < 400; i++) {
    const id = randomBytes(32).toString("base64url");
    const message = deviceLoginMessage(project, id, publicKey);
    if (verify(null, message, weak, forgery)) return id;
  }
  throw Error("No forgeable id found");
};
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
    accept(db, id, start + 1);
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
    "rotating a linked hash keeps the fifteen approved fields",
    async (db) => {
      const id = approved(db);
      const { token } = await redeem(db, proof(id));
      const before = entryOf(db, id)!;
      const tokenHash = sha("replacement");
      rotateApproval(db, seal, sha(token.split(".")[1]!), tokenHash, start + 5);
      expect(entryOf(db, id)).toEqual({ ...before, tokenHash });
      expect(Object.keys(entryOf(db, id)!)).toHaveLength(15);
    },
  );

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
    const fill = (now: number) => {
      const write = () => {
        for (let i = 0; i < 16; i++) ask(db, now);
      };
      if (kind === "production file") db.transaction(write);
      else write();
    };
    fill(start);
    expect(await failure(() => ask(db, start + 10 * minute - 1))).toEqual(
      refused,
    );
    fill(start + 10 * minute);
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

  check("a refused redeem on a new store creates nothing", async (db) => {
    const unknown = proof(randomBytes(32).toString("base64url"));
    expect(await failure(() => redeem(db, unknown))).toEqual(refused);
    expect(schemaOf(db)).toEqual([]);
    const waiting = proof(ask(db).id);
    const before = schemaOf(db);
    expect(await failure(() => redeem(db, waiting))).toEqual(refused);
    expect(schemaOf(db)).toEqual(before);
  });

  check(
    "a redeem that rolls back on a new store leaves the next one working",
    async (db) => {
      const id = approved(db);
      const before = schemaOf(db);
      blockApprovalWrites(db);
      expect((await failure(() => redeem(db, proof(id)))).message).toContain(
        "link stopped",
      );
      db.exec("DROP TRIGGER stop_link");
      expect(schemaOf(db)).toEqual(before);
      const issued = await redeem(db, proof(id));
      host.sync.rotateEpoch(db);
      expect(host.sync.info(db, seal)?.epoch).toMatch(/^sha256:/);
      expect(host.sync.tokenState(db, seal, issued.id, start + 3)).toBe("live");
    },
  );

  for (const [name, sql] of Object.entries(damages)) {
    check("revoking works when approvals have " + name, async (db) => {
      const now = Date.now();
      const id = approved(db, now);
      const issued = await redeem(db, proof(id), now + 2);
      await command(db, issued, now + 3, "issue.create", { title: "Leased" });
      await command(db, issued, now + 3, "issue.claim", {
        id: "proj-1",
        ttlSeconds: 600,
      });
      const linked = entryOf(db, id) as unknown as Parameters<
        typeof hasApproval
      >[3];
      expect(hasApproval(db, seal, issued.token, linked)).toBe(true);
      db.exec(sql);
      expect(hasApproval(db, seal, issued.token, linked)).toBe(false);
      const before = [schemaOf(db), approvalRows(db)];
      let reply: unknown;
      const lines = await logged(async () => {
        reply = await call(db, "revoke", { id: issued.id }, now + 4);
      });
      expect(reply).toMatchObject({
        status: 200,
        body: { value: { leasesReleased: true } },
      });
      expect(host.sync.tokenState(db, seal, issued.id, now + 5)).toBe(
        "revoked",
      );
      expect(lines).toEqual([damageLine]);
      expect([schemaOf(db), approvalRows(db)]).toEqual(before);
    });

    check("old tokens are purged when approvals have " + name, async (db) => {
      const old = await redeem(db, proof(approved(db)));
      db.exec(sql);
      const before = [schemaOf(db), approvalRows(db)];
      const lines = await logged(() =>
        host.tokens.issue(db, seal, labels, purgeAt),
      );
      expect(lines).toEqual([damageLine]);
      expect(host.sync.tokenState(db, seal, old.id, purgeAt)).toBe("missing");
      expect([schemaOf(db), approvalRows(db)]).toEqual(before);
    });
  }

  for (const [name, message, breakWrites] of [
    [
      "an ignored approval write",
      "Invalid approval store",
      (db: Db): Db => {
        db.exec(
          "CREATE TRIGGER skip_link BEFORE INSERT ON serve_approvals BEGIN SELECT RAISE(IGNORE); END",
        );
        return db;
      },
    ],
    [
      "a full disk",
      "database or disk is full",
      (db: Db): Db => ({
        ...db,
        run: (sql, params) => {
          if (sql.startsWith("INSERT INTO serve_approvals"))
            throw Error("database or disk is full");
          return db.run(sql, params);
        },
      }),
    ],
    [
      "a locked approval read",
      "database is locked",
      (db: Db): Db => ({
        ...db,
        all: (sql, params) => {
          if (sql.includes("FROM serve_approvals"))
            throw Error("database is locked");
          return db.all(sql, params);
        },
      }),
    ],
  ] as const)
    check(name + " undoes the whole revoke", async (db) => {
      const issued = await redeem(db, proof(approved(db)));
      const broken = breakWrites(db);
      expect(() =>
        host.tokens.revoke(broken, seal, issued.id, start + 4),
      ).toThrow(message);
      expect(host.sync.tokenState(db, seal, issued.id, start + 5)).toBe("live");
    });

  check(
    "a signature made for one request id can't redeem another",
    async (db) => {
      const [first, second] = [approved(db), approved(db)] as const;
      const { signature } = proof(first);
      expect(
        await failure(() => redeem(db, { ...proof(second), signature })),
      ).toEqual(refused);
      expect(tokenCount(db)).toBe(0);
      await redeem(db, proof(second));
      expect(entryOf(db, first)?.tokenHash).toBeNull();
    },
  );

  check(
    "simultaneous devices can redeem only their own approvals",
    async (db) => {
      const tablet = newKey();
      const phoneId = ask(db).id;
      const tabletId = ask(db, start, {
        device: "tablet",
        publicKey: tablet.publicKey,
      }).id;
      expect(
        pending(db, seal, start)
          .map((item) => item.id)
          .sort(),
      ).toEqual([phoneId, tabletId].sort());
      accept(db, phoneId, start + 1);
      expect(await failure(() => redeem(db, proof(phoneId, tablet)))).toEqual(
        refused,
      );
      expect(await failure(() => redeem(db, proof(tabletId, tablet)))).toEqual(
        refused,
      );
      const phone = await redeem(db, proof(phoneId));
      accept(db, tabletId, start + 3);
      expect(
        await failure(() => redeem(db, proof(tabletId), start + 4)),
      ).toEqual(refused);
      const second = await redeem(db, proof(tabletId, tablet), start + 4);
      expect(second.id).not.toBe(phone.id);
    },
  );

  check("one key used for two requests needs two approvals", async (db) => {
    const [first, second] = [ask(db).id, ask(db).id] as const;
    expect(first).not.toBe(second);
    accept(db, first, start + 1);
    const one = await redeem(db, proof(first));
    expect(await failure(() => redeem(db, proof(second)))).toEqual(refused);
    accept(db, second, start + 3);
    const two = await redeem(db, proof(second), start + 4);
    expect(two.id).not.toBe(one.id);
    host.tokens.revoke(db, seal, one.id, start + 5);
    expect(entryOf(db, first)?.status).toBe("denied");
    expect(entryOf(db, second)?.status).toBe("approved");
  });

  check("a key anyone can sign for can't redeem an approval", async (db) => {
    for (const [name, publicKey] of weakKeys) {
      const id = forgeableId(publicKey);
      const fingerprint = createHash("sha256")
        .update(Buffer.from(publicKey, "base64url"))
        .digest("hex");
      addPending(
        db,
        seal,
        { ...labels, id, fingerprint, project, expiresAt: start + minute },
        start,
      );
      accept(db, id, start + 1);
      const signature = forgery.toString("base64url");
      expect([
        name,
        await failure(() => redeem(db, { id, publicKey, signature })),
      ]).toEqual([name, refused]);
    }
    expect(tokenCount(db)).toBe(0);
  });

  check(
    "a renewable redeem signed for the ordinary redeem is refused",
    async (db) => {
      const id = approved(db);
      const attempt = () =>
        handleDeviceRequest(
          db,
          seal,
          project,
          "redeem",
          { ...proof(id), renewable: true },
          start + 2,
        );
      expect(await failure(attempt)).toEqual(refused);
      expect(tokenCount(db)).toBe(0);
      expect(renewalCount(db)).toBe(0);
      expect(entryOf(db, id)?.tokenHash).toBeNull();
    },
  );

  check(
    "an ordinary redeem signed for the renewable redeem is refused",
    async (db) => {
      const id = approved(db);
      const { publicKey, signature } = renewableProof(id);
      const attempt = () =>
        handleDeviceRequest(
          db,
          seal,
          project,
          "redeem",
          { id, publicKey, signature },
          start + 2,
        );
      expect(await failure(attempt)).toEqual(refused);
      expect(tokenCount(db)).toBe(0);
      expect(renewalCount(db)).toBe(0);
      expect(entryOf(db, id)?.tokenHash).toBeNull();
    },
  );

  check("a renewable redeem signed by another key is refused", async (db) => {
    const id = approved(db);
    const stranger = newKey();
    const attempt = () =>
      handleDeviceRequest(
        db,
        seal,
        project,
        "redeem",
        renewableProof(id, stranger),
        start + 2,
      );
    expect(await failure(attempt)).toEqual(refused);
    expect(tokenCount(db)).toBe(0);
    expect(renewalCount(db)).toBe(0);
    expect(entryOf(db, id)?.tokenHash).toBeNull();
  });

  check(
    "a renewable redeem before approval or after denial is refused",
    async (db) => {
      const waiting = ask(db).id;
      const denied = ask(db).id;
      deny(db, seal, denied, start + 1);
      for (const id of [waiting, denied]) {
        const attempt = () =>
          handleDeviceRequest(
            db,
            seal,
            project,
            "redeem",
            renewableProof(id),
            start + 2,
          );
        expect(await failure(attempt)).toEqual(refused);
        expect(tokenCount(db)).toBe(0);
        expect(renewalCount(db)).toBe(0);
      }
      expect(entryOf(db, waiting)?.status).toBe("pending");
      expect(entryOf(db, denied)?.status).toBe("denied");
    },
  );

  check(
    "a second renewable redeem of a redeemed request is refused with one token and one renewal",
    async (db) => {
      const id = approved(db);
      const input = renewableProof(id);
      const first = await handleDeviceRequest(
        db,
        seal,
        project,
        "redeem",
        input,
        start + 2,
      );
      expect(Object.keys(first).sort()).toEqual(["expiresAt", "token"]);
      if (!("token" in first)) throw Error("Expected a token");
      expect(typeof first.token).toBe("string");
      expect(tokenCount(db)).toBe(1);
      expect(renewalCount(db)).toBe(1);
      const renewalRows = () =>
        db.all("SELECT id, body, mac FROM serve_renewals ORDER BY id");
      const before = renewalRows();
      const second = () =>
        handleDeviceRequest(db, seal, project, "redeem", input, start + 3);
      expect(await failure(second)).toEqual(refused);
      expect(tokenCount(db)).toBe(1);
      expect(renewalCount(db)).toBe(1);
      expect(renewalRows()).toEqual(before);
      expect(entryOf(db, id)?.tokenHash).toBe(
        db.get(`SELECT hash FROM ${V3_TOKENS}`)?.hash,
      );
    },
  );
}

test("weak and non-canonical keys are refused when filed", async () => {
  const db = await databases["test database"]();
  const aboveField = Array.from({ length: 19 }, (_, i) =>
    encodeY(prime + BigInt(i)),
  );
  for (const publicKey of [...weakKeys.map(([, weak]) => weak), ...aboveField])
    expect([
      publicKey,
      await failure(() => ask(db, start, { publicKey })),
    ]).toMatchObject([publicKey, { error: { code: "INPUT_INVALID" } }]);
  expect(hasTable(db, "serve_approvals")).toBe(false);
  for (let i = 0; i < 16; i++)
    ask(db, start, { publicKey: newKey().publicKey });
}, 5000);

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
  accept(db, "x", start);
  const link = () =>
    linkApproval(db, seal, "fct_a.b", "x", start, {
      device: "other",
      fingerprint: "f",
      project,
    });
  expect(await failure(link)).toEqual(refused);
}, 5000);

for (const skew of [-20, 0, 20])
  test(`request proves the mesh key, binds renewal and stores the exact Home expiry with ${skew} minutes of clock skew`, async () => {
    const { handleDeviceRequest } =
      await import("../../cloud/src/serve-bridge.ts");
    const { sandbox } = await import("../assembly/cloud-fixture.ts");
    const { meshIdentity } =
      await import("../../src/assembly/mesh-identity.ts");
    const { writeMeshNodeConfig, readMeshNodeConfig } =
      await import("../../src/assembly/mesh-config.ts");
    const { createRemote } =
      await import("../../src/assembly/remote-connect.ts");
    const { readEmptyProject } = await import("../assembly/cloud-fixture.ts");
    const db = await databases["test database"]();
    const sb = sandbox();
    cleanup.push(() => sb.close());
    const identity = await meshIdentity(sb.deviceRoot).acquire();
    writeMeshNodeConfig(sb.deviceRoot, {
      ...readMeshNodeConfig(sb.deviceRoot),
      nodeId: "tablet",
    });
    let now = Date.now();
    const lines: string[] = [];
    let token = "";
    const remote = createRemote({
      ...sb,
      env: { FORGE_DEVICE_ID: "tablet", FORGE_DEVICE_ROOT: sb.deviceRoot },
      signal: new AbortController().signal,
      now: () => now + skew * minute,
      progress: (line) => lines.push(line),
      handles: { kind: "unavailable", reason: "test", remedy: "test" },
      wait: (ms) => {
        now += ms;
        return Promise.resolve();
      },
      fetch: async (url, init) => {
        if (!url.includes("/device/")) return readEmptyProject(url, init);
        const action = url.endsWith("request") ? "request" : "redeem";
        const result = await handleDeviceRequest(
          db,
          seal,
          project,
          action,
          JSON.parse(init.body!),
          now,
        );
        if ("id" in result) accept(db, result.id, now + 1);
        else token = result.token;
        return Response.json(result);
      },
    });
    const result = await remote.connect({
      url: "http://127.0.0.1:8787",
      project,
      request: true,
    });
    expect((await remote.status({})).expiresAt).toBe(
      new Date(now + 7 * day).toISOString(),
    );
    expect(JSON.stringify([result, lines])).not.toContain(token);
    expect(lines.join("")).toContain("tablet");
    const publicKey = createPublicKey(identity.privateKey).export({
      format: "jwk",
    }).x!;
    expect(JSON.stringify(db.all("SELECT body FROM serve_renewals"))).toContain(
      publicKey,
    );
  }, 15000);
