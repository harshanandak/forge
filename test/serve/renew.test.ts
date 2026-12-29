import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabaseAt } from "../../src/assembly/serve/commands.ts";
import { createHmac, createHash, generateKeyPairSync, sign } from "node:crypto";
import { expect, test, spyOn } from "bun:test";
import { createV3Host, listDevices } from "../../cloud/src/serve-bridge.ts";
import { makeDatabase } from "./support.ts";

const digest = (secret: string) =>
  createHash("sha256").update(secret).digest("hex");
const keys = () => generateKeyPairSync("ed25519");
const now = 1800000000000;
const seal = "G".repeat(43);
const week = 604800000;
const secret = "Q".repeat(43);
const newHash = digest(secret);
async function fixture(bound = true, path?: string) {
  const db = makeDatabase(path);
  const host = createV3Host();
  const pair = keys();
  const publicKey = pair.publicKey.export({ format: "jwk" }).x!;
  const device = await host.tokens.issue(
    db,
    seal,
    {
      device: "phone",
      session: "one",
      ttlMs: 600000,
      ...(bound ? { publicKey } : {}),
    },
    now,
  );
  const hash = digest(device.token.split(".")[1]!);
  const proof = (
    changes: Record<string, unknown> = {},
    key = pair.privateKey,
  ) => {
    const signed = {
      project: "proj",
      id: device.id,
      hash,
      newHash,
      time: now,
      ...changes,
    };
    const bytes = Buffer.from(
      JSON.stringify([
        "forge/serve/token-renew/v1",
        signed.project,
        signed.id,
        signed.hash,
        signed.newHash,
        signed.time,
      ]),
    );
    return {
      newHash,
      time: now,
      signature: sign(null, bytes, key).toString("base64url"),
    };
  };
  const renew = (input: unknown, presented = device.token, time = now) =>
    host.handler({
      project: "proj",
      route: "token/renew",
      state: false,
      body: JSON.stringify(input),
      db,
      seal,
      auth: {
        kind: "device",
        tokenId: device.id,
        device: device.device,
        expiresAt: device.expiresAt,
        session: device.session,
      },
      now: time,
      method: "POST",
      search: "",
      presented,
    });
  return {
    host,
    db,
    device,
    hash,
    publicKey,
    proof,
    renew,
    close: async () => {
      await host.close();
      db.close();
    },
  };
}
const refused = {
  error: { code: "AUTH_INVALID", message: "Token is not valid" },
};
test("renewal requires both credentials and signs each field within two minutes", async () => {
  const f = await fixture();
  try {
    const good = f.proof();
    for (const input of [
      { newHash, time: now },
      f.proof({}, keys().privateKey),
      f.proof({ project: "other" }),
      f.proof({ id: "a".repeat(16) }),
      f.proof({ hash: "c".repeat(64) }),
      f.proof({ newHash: "d".repeat(64) }),
      { ...good, time: now + 1 },
      { ...good, ttlMs: week + 1 },
      { ...f.proof({ newHash: f.hash }), newHash: f.hash },
    ]) {
      await expect(f.renew(input)).rejects.toMatchObject(refused);
    }
    await expect(
      f.renew(good, `fct_${f.device.id}.${secret}`),
    ).rejects.toMatchObject(refused);
    for (const delta of [-120001, 120001])
      await expect(
        f.renew(good, f.device.token, now + delta),
      ).rejects.toMatchObject(refused);
  } finally {
    await f.close();
  }
}, 30000);
for (const reason of ["unbound", "revoked", "expired", "restore", "tamper"]) {
  test(`renewal refuses ${reason}`, async () => {
    const f = await fixture(reason !== "unbound");
    try {
      if (reason === "revoked")
        f.host.tokens.revoke(f.db, seal, f.device.id, now);
      if (reason === "restore") f.host.sync.rotateEpoch(f.db);
      const replacement = keys();
      if (reason === "tamper")
        f.db.run("UPDATE serve_renewals SET body=replace(body,?,?)", [
          f.publicKey,
          replacement.publicKey.export({ format: "jwk" }).x!,
        ]);
      const time = reason === "expired" ? f.device.expiresAt : now;
      await expect(
        f.renew(
          {
            ...f.proof(
              { time },
              reason === "tamper" ? replacement.privateKey : undefined,
            ),
            time,
          },
          f.device.token,
          time,
        ),
      ).rejects.toMatchObject(refused);
    } finally {
      await f.close();
    }
  }, 30000);
}
test("one rotation wins, preserving id and creation time without exposing proof material", async () => {
  const f = await fixture();
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    const input = f.proof();
    const results = await Promise.allSettled([f.renew(input), f.renew(input)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    await expect(f.renew(input)).rejects.toMatchObject(refused);
    const bearer = `fct_${f.device.id}.${secret}`;
    const identity = await f.host.tokens.authorize(f.db, seal, bearer, now);
    expect(identity).toMatchObject({
      tokenId: f.device.id,
      expiresAt: now + week,
    });
    const devices = listDevices(f.db, seal);
    expect(devices).toEqual([
      {
        id: f.device.id,
        name: "phone",
        created: now,
        expires: now + week,
        revoked: null,
      },
    ]);
    const output = JSON.stringify([results, devices, log.mock.calls]);
    for (const value of [
      f.device.token,
      f.hash,
      newHash,
      input.signature,
      f.publicKey,
      secret,
    ])
      expect(output.includes(value)).toBe(false);
  } finally {
    log.mockRestore();
    await f.close();
  }
}, 30000);

const labels = { device: "phone", session: "one", ttlMs: 600000 };
const table = "SELECT 1 FROM sqlite_schema WHERE name='serve_renewals'";
const rows = "SELECT id FROM serve_renewals";
const legacyMac = (id: string, hash: string, revoked: number | null) => {
  const key = Buffer.from(seal, "base64url");
  const prefix = createHash("sha256").update(key).digest("hex").slice(0, 16);
  const parts = [
    "forge/v3/token/1",
    digest(seal),
    id,
    hash,
    "phone",
    "one",
    null,
    null,
    now + 600000,
    revoked,
  ];
  return (
    prefix +
    "." +
    createHmac("sha256", key).update(JSON.stringify(parts)).digest("hex")
  );
};
test("main reads every token and can revoke an older device after a keyed mint", async () => {
  const f = await fixture(false);
  try {
    expect(f.db.get(table)).toBeUndefined();
    const keyed = await f.host.tokens.issue(
      f.db,
      seal,
      { ...labels, publicKey: f.publicKey },
      now,
    );
    f.host.tokens.checkFormat?.(f.db);
    const next = await f.host.tokens.issue(f.db, seal, labels, now);
    for (const { id, token } of [f.device, keyed, next]) {
      await expect(
        f.host.tokens.authorize(f.db, seal, token, now),
      ).resolves.toMatchObject({ tokenId: id });
      const hash = digest(token.split(".")[1]!);
      expect(
        f.db.get("SELECT * FROM cloud_v3_tokens WHERE id=?", [id]),
      ).toEqual({
        id,
        hash,
        device: "phone",
        session: "one",
        agent: null,
        harness: null,
        expires_at: now + 600000,
        revoked_at: null,
        mac: legacyMac(id, hash, null),
        approver: null,
      });
    }
    expect(
      f.db.run(
        "UPDATE cloud_v3_tokens SET revoked_at=?, mac=? WHERE id=? AND revoked_at IS NULL",
        [now, legacyMac(f.device.id, f.hash, now), f.device.id],
      ).changes,
    ).toBe(1);
    expect(f.host.sync.tokenState(f.db, seal, f.device.id, now)).toBe(
      "revoked",
    );
    f.host.tokens.revoke(f.db, seal, keyed.id, now);
    expect(f.db.all(rows)).toEqual([]);
  } finally {
    await f.close();
  }
}, 30000);
test("purging an expired token removes its renewal record", async () => {
  const f = await fixture();
  try {
    expect(f.db.all(rows)).toEqual([{ id: f.device.id }]);
    await f.host.tokens.issue(f.db, seal, labels, now + 2 * week);
    expect(f.db.all(rows)).toEqual([]);
  } finally {
    await f.close();
  }
}, 30000);
test("a valid binding for the same key on another token cannot authorize renewal", async () => {
  const f = await fixture();
  try {
    const other = await f.host.tokens.issue(
      f.db,
      seal,
      { ...labels, publicKey: f.publicKey },
      now + 1,
    );
    f.db.run("DELETE FROM serve_renewals WHERE id=?", [f.device.id]);
    f.db.run("UPDATE serve_renewals SET id=? WHERE id=?", [
      f.device.id,
      other.id,
    ]);
    await expect(f.renew(f.proof())).rejects.toMatchObject(refused);
  } finally {
    await f.close();
  }
}, 30000);
for (const mode of ["list", "locked"])
  test(
    "file-backed device " + mode,
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "forge-renew-"));
      const path = join(dir, "home.sqlite");
      try {
        const f = await fixture(true, path);
        try {
          const db = await openDatabaseAt(path);
          try {
            if (mode === "list") {
              expect(listDevices(db, seal)).toEqual([
                {
                  id: f.device.id,
                  name: "phone",
                  created: now,
                  expires: f.device.expiresAt,
                  revoked: null,
                },
              ]);
              return;
            }
            db.exec("BEGIN IMMEDIATE");
            const log = spyOn(console, "error").mockImplementation(() => {});
            try {
              await expect(f.renew(f.proof())).rejects.toMatchObject({
                error: { code: "UNAVAILABLE", retry: "safe" },
              });
              expect(log.mock.calls).toEqual([
                ['{"event":"serve.renewal_unavailable"}'],
              ]);
            } finally {
              log.mockRestore();
              db.exec("ROLLBACK");
            }
            await expect(f.renew(f.proof())).resolves.toMatchObject({
              status: 200,
            });
          } finally {
            db.close();
          }
        } finally {
          await f.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30000,
  );

test("an orphaned binding cannot replace a live bearer", async () => {
  const f = await fixture();
  try {
    f.db.run("DELETE FROM cloud_v3_tokens WHERE id=?", [f.device.id]);
    expect(f.db.all(rows)).toEqual([{ id: f.device.id }]);
    await expect(f.renew(f.proof())).rejects.toMatchObject(refused);
  } finally {
    await f.close();
  }
}, 30000);
test("a failed hash write is retryable and does not expose storage details", async () => {
  const f = await fixture();
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    f.db.exec(
      "CREATE TRIGGER full_disk BEFORE UPDATE ON cloud_v3_tokens BEGIN SELECT RAISE(ABORT,'database or disk is full'); END",
    );
    await expect(f.renew(f.proof())).rejects.toMatchObject({
      error: {
        code: "UNAVAILABLE",
        message: "Renewal temporarily unavailable",
        retry: "safe",
      },
    });
    expect(log.mock.calls).toEqual([['{"event":"serve.renewal_unavailable"}']]);
    expect(f.db.get("SELECT hash FROM cloud_v3_tokens")?.hash).toBe(f.hash);
  } finally {
    log.mockRestore();
    await f.close();
  }
}, 30000);
