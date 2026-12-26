import { canonicalBinding } from "../../src/contract/scope-binding.ts";
import { expect, setDefaultTimeout, test } from "bun:test";
import {
  checkStartPin,
  deviceKeys,
  verifyLogin,
} from "../../src/assembly/login-enrollment.ts";

setDefaultTimeout(5_000);
const target = { origin: "https://host.example", project: "alpha" };
const scope = {
  projectId: "incarnation",
  zoneId: "org",
  assignmentGeneration: 1,
  signingPublicKey: Buffer.alloc(32, 1).toString("base64url"),
};
test("signed start requires a key id before browser approval", () => {
  expect(() => checkStartPin(undefined, scope, target)).toThrow();
  expect(
    checkStartPin(undefined, { ...scope, kid: "key" }, target).firstTrust,
  ).toBe(true);
});

test("signed answers allow 60 seconds of issue skew without extending expiry", async () => {
  const keys = deviceKeys();
  const pair = await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ]);
  if (!("publicKey" in pair)) throw new Error("Expected a key pair");
  const { privateKey } = pair;
  const signingPublicKey = Buffer.from(
    await crypto.subtle.exportKey("raw", pair.publicKey),
  ).toString("base64url");
  const start = { ...scope, kid: "first", signingPublicKey };
  const now = 1800000000;
  async function answer(offset: number, exp = now + 3600, current = keys) {
    const binding = {
      issuer: target.origin,
      ...target,
      projectId: scope.projectId,
      zoneId: scope.zoneId,
      assignmentGeneration: 1,
      kid: start.kid,
      deviceId: "dev-1",
      principalId: "owner",
      credentialId: "0123456789abcdef",
      deviceKeyId: keys.deviceKeyId,
      iat: now + offset,
      exp,
    };
    const signature = Array.from(
      new Uint8Array(
        await crypto.subtle.sign(
          "Ed25519",
          privateKey,
          canonicalBinding(binding),
        ),
      ),
    );
    const text = JSON.stringify({
      id: binding.credentialId,
      device: binding.deviceId,
      expiresAt: new Date(exp * 1000).toISOString(),
      binding: { binding, signature, signingPublicKey },
    });
    return verifyLogin(text, start, target, current, now * 1000, undefined);
  }
  expect((await answer(1)).enrollment).toBeDefined();
  expect((await answer(60)).enrollment).toBeDefined();
  await expect(answer(0, now + 3600, deviceKeys())).rejects.toThrow();
  await expect(answer(61)).rejects.toThrow();
  await expect(answer(-60, now)).rejects.toThrow();
});
