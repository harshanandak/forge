import { createHash, generateKeyPairSync, sign } from "node:crypto";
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
async function fixture(bound = true) {
  const db = makeDatabase();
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
        f.db.run("UPDATE cloud_v3_tokens SET renewal=replace(renewal,?,?)", [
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
