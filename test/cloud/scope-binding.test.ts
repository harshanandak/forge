import { expect, setDefaultTimeout, test } from "bun:test";
import {
  canonicalBinding,
  verifyBindingSignature,
} from "../../src/contract/scope-binding.ts";
import {
  issueBinding,
  verifyBinding,
  possessionBytes,
} from "../../cloud/src/v3-binding.ts";

setDefaultTimeout(5000);
const audience = {
  origin: "https://forge.example",
  project: "forge",
  projectId: "p",
};
const zone = { zoneId: "z", assignmentGeneration: 3 };
const binding = {
  issuer: "issuer",
  kid: "k",
  ...audience,
  ...zone,
  deviceId: "d",
  principalId: "u",
  credentialId: "c",
  deviceKeyId: "dk",
  iat: 100,
  exp: 200,
};
const pair = async () =>
  (await crypto.subtle.generateKey("Ed25519", false, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
const pinsFor = (key: CryptoKey, issuer = "issuer", kid = "k") =>
  new Map([[issuer, new Map([[kid, key]])]]);

test("canonical bytes and fixed Ed25519 signature survive reordered fields", async () => {
  const reordered = {
    exp: 200,
    ...Object.fromEntries(Object.entries(binding).reverse()),
  } as typeof binding;
  expect(new TextDecoder().decode(canonicalBinding(reordered))).toBe(
    '["forge.scope-binding.v1","issuer","k","https://forge.example","forge","p","z",3,"d","u","c","dk",100,200]',
  );
  const key = await crypto.subtle.importKey(
    "jwk",
    {
      kty: "OKP",
      crv: "Ed25519",
      x: "YPeyJoBfAi1FZC1Jr5XV8bFBZbHTtEnffKTO6hTyyC0",
    },
    "Ed25519",
    false,
    ["verify"],
  );
  const signature = new Uint8Array(
    Buffer.from(
      "0NutaceNyv6Sa45VHj3PRa5b/LAK4R9vjULVnFyIcm/Kq9/0+AHDZPd1cKwz+jLUnfiV7zm9fj5YZon0NwZdDQ==",
      "base64",
    ),
  );
  expect(
    await verifyBindingSignature(
      { binding: reordered, signature },
      pinsFor(key),
    ),
  ).toEqual(binding);
});

async function fixture() {
  const issuer = await pair();
  const device = await pair();
  const issued = await issueBinding(binding, issuer.privateKey);
  if (!issued.ok) throw new Error(issued.code);
  const pending = new Set(["challenge"]);
  const prove = async (key: CryptoKey, nonce = "challenge") => ({
    nonce,
    signature: new Uint8Array(
      await crypto.subtle.sign("Ed25519", key, possessionBytes(binding, nonce)),
    ),
  });
  const context = {
    pins: pinsFor(issuer.publicKey),
    audience,
    zone,
    nowSeconds: 100,
    enrolled: { deviceId: "d", deviceKeyId: "dk", key: device.publicKey },
    nonces: {
      consumeOnce: (nonce: string) => Promise.resolve(pending.delete(nonce)),
    },
  };
  return {
    signed: issued.value,
    context,
    request: { ...context, proof: await prove(device.privateKey) },
    issuer,
    device,
    prove,
  };
}

test("tampering with any single field invalidates the signature", async () => {
  const { signed, request } = await fixture();
  for (const [field, value] of Object.entries(binding)) {
    const changed = {
      ...binding,
      [field]: typeof value === "number" ? value + 1 : value + "!",
    };
    expect(
      await verifyBinding({ ...signed, binding: changed }, request),
    ).toEqual({ ok: false, code: "BINDING_INVALID" });
  }
});

test("wrong issuer, kid or unpinned signing key is invalid", async () => {
  const { signed, request, issuer, device } = await fixture();
  for (const pins of [
    pinsFor(issuer.publicKey, "other"),
    pinsFor(issuer.publicKey, "issuer", "other"),
    pinsFor(device.publicKey),
  ]) {
    expect(await verifyBinding(signed, { ...request, pins })).toEqual({
      ok: false,
      code: "BINDING_INVALID",
    });
  }
});

test("wrong origin, project, projectId or zone refuses the binding", async () => {
  const { signed, request } = await fixture();
  for (const field of Object.keys(audience)) {
    expect(
      await verifyBinding(signed, {
        ...request,
        audience: { ...audience, [field]: "other" },
      }),
    ).toEqual({ ok: false, code: "BINDING_AUDIENCE" });
  }
  expect(
    await verifyBinding(signed, {
      ...request,
      zone: { ...zone, zoneId: "other" },
    }),
  ).toEqual({ ok: false, code: "BINDING_ZONE" });
});

test("future issuance and expiry at or before now are refused", async () => {
  const { signed, request } = await fixture();
  for (const nowSeconds of [99, 200, 201]) {
    expect(await verifyBinding(signed, { ...request, nowSeconds })).toEqual({
      ok: false,
      code: "BINDING_EXPIRED",
    });
  }
});

test("copied binding without proof or signed by another device leaves the nonce available", async () => {
  const { signed, context, request, prove } = await fixture();
  const denied = { ok: false, code: "BINDING_POSSESSION" } as const;
  expect(await verifyBinding(signed, context)).toEqual(denied);
  expect(
    await verifyBinding(signed, {
      ...context,
      proof: await prove((await pair()).privateKey),
    }),
  ).toEqual(denied);
  expect(await verifyBinding(signed, request)).toEqual({
    ok: true,
    value: binding,
  });
});

test("fresh enrolled proof grants the bound scope once and rejects replay", async () => {
  const { signed, request } = await fixture();
  expect(await verifyBinding(signed, request)).toEqual({
    ok: true,
    value: binding,
  });
  expect(await verifyBinding(signed, request)).toEqual({
    ok: false,
    code: "BINDING_REPLAY",
  });
});

test("only outstanding server challenges for this exact enrollment work once", async () => {
  const { BindingChallenges } =
    await import("../../cloud/src/binding-challenges.ts");
  let now = 1000;
  const store = new BindingChallenges(() => now);
  const nonce = store.issue(binding);
  expect(await store.consumeOnce("invented", binding)).toBe(false);
  for (const change of [
    { deviceId: "other" },
    { deviceKeyId: "other" },
    { assignmentGeneration: 4 },
    { credentialId: "other" },
  ])
    expect(await store.consumeOnce(nonce, { ...binding, ...change })).toBe(
      false,
    );
  expect(await new BindingChallenges().consumeOnce(nonce, binding)).toBe(false);
  expect(
    await Promise.all([
      store.consumeOnce(nonce, binding),
      store.consumeOnce(nonce, binding),
    ]),
  ).toEqual([true, false]);
  const expired = store.issue(binding);
  now += 30000;
  expect(await store.consumeOnce(expired, binding)).toBe(false);
  const oldest = store.issue(binding);
  for (let i = 0; i < 1024; i++) store.issue(binding);
  expect(await store.consumeOnce(oldest, binding)).toBe(false);
});
