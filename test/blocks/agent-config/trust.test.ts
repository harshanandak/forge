import { expect, setDefaultTimeout, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { yamlConfigCodec } from "../../../src/adapters/config-yaml/index.ts";
import { compileBundle } from "../../../src/blocks/agent-config/index.ts";
import { PIN_PATH } from "../../../src/blocks/agent-config/source.ts";
import {
  normalizePublicKeyPem,
  parseSignedPin,
  parseTrustRecord,
  signBundlePin,
  TRUST_SCHEMA_VERSION,
  verifyBundlePin,
  verifyBundleTrust,
  type DeviceTrustRecord,
} from "../../../src/blocks/agent-config/trust.ts";

setDefaultTimeout(15_000);

const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

function trustRecord(
  overrides: Partial<DeviceTrustRecord> = {},
): DeviceTrustRecord {
  return {
    schemaVersion: TRUST_SCHEMA_VERSION,
    profile: "personal",
    revision: 1,
    pinnedDigest: DIGEST_A,
    updatedAt: "2026-12-18T00:00:00.000Z",
    ...overrides,
  };
}

test("normalizePublicKeyPem accepts Ed25519 SPKI PEM and rejects other keys", () => {
  const ed = keypair();
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  expect(normalizePublicKeyPem(ed.publicKey)).toBe(ed.publicKey);
  expect(normalizePublicKeyPem(ed.privateKey)).toBeUndefined();
  expect(
    normalizePublicKeyPem(
      rsa.publicKey.export({ type: "spki", format: "pem" }).toString(),
    ),
  ).toBeUndefined();
  expect(normalizePublicKeyPem("not-a-key")).toBeUndefined();
});

test("signBundlePin and verifyBundlePin detect tampering across every field", () => {
  const owner = keypair();
  const other = keypair();
  const pin = signBundlePin("personal", 2, DIGEST_A, owner.privateKey);
  expect(verifyBundlePin(pin, owner.publicKey)).toBe(true);
  expect(verifyBundlePin(pin, other.publicKey)).toBe(false);
  expect(
    verifyBundlePin({ ...pin, bundleDigest: DIGEST_B }, owner.publicKey),
  ).toBe(false);
  expect(verifyBundlePin({ ...pin, revision: 3 }, owner.publicKey)).toBe(false);
  expect(verifyBundlePin({ ...pin, profile: "work" }, owner.publicKey)).toBe(
    false,
  );
  expect(() =>
    signBundlePin("personal", 0, DIGEST_A, owner.privateKey),
  ).toThrow();
  expect(() =>
    signBundlePin("BAD PROFILE", 1, DIGEST_A, owner.privateKey),
  ).toThrow();
  expect(() =>
    signBundlePin("personal", 1, "not-a-digest", owner.privateKey),
  ).toThrow();
  const nonCanonical = `${pin.signature.slice(0, 85)}B==`;
  expect(
    verifyBundlePin({ ...pin, signature: nonCanonical }, owner.publicKey),
  ).toBe(false);
});

test("parseTrustRecord and parseSignedPin reject duplicate keys and malformed payloads", () => {
  const ed = keypair();
  const valid = trustRecord({ publicKey: ed.publicKey });
  expect(parseTrustRecord(JSON.stringify(valid))).toEqual(valid);
  expect(
    parseTrustRecord(
      `{"schemaVersion":"${TRUST_SCHEMA_VERSION}","profile":"personal","profile":"work","revision":1,"updatedAt":"2026-12-18T00:00:00.000Z"}`,
    ),
  ).toBeUndefined();
  expect(
    parseTrustRecord(JSON.stringify({ ...valid, publicKey: "bad" })),
  ).toBeUndefined();
  expect(parseSignedPin(new Uint8Array([0xff, 0xfe]))).toBeUndefined();
  const pin = signBundlePin("personal", 1, DIGEST_A, ed.privateKey);
  expect(parseSignedPin(new TextEncoder().encode(JSON.stringify(pin)))).toEqual(
    pin,
  );
  expect(
    parseSignedPin(
      new TextEncoder().encode(JSON.stringify({ ...pin, extra: true })),
    ),
  ).toBeUndefined();
});

test("verifyBundleTrust enforces scope, local pin, signed pin and monotonic revisions", () => {
  const owner = keypair();
  const other = keypair();
  const encode = (value: unknown) =>
    new TextEncoder().encode(JSON.stringify(value));

  expect(
    verifyBundleTrust({
      trust: undefined,
      profile: "personal",
      bundleDigest: DIGEST_A,
    }),
  ).toMatchObject({ ok: false, code: "UNINITIALIZED" });

  expect(
    verifyBundleTrust({
      trust: trustRecord({ profile: "work" }),
      profile: "personal",
      bundleDigest: DIGEST_A,
    }),
  ).toMatchObject({ ok: false, code: "SCOPE_MISMATCH" });

  expect(
    verifyBundleTrust({
      trust: {
        schemaVersion: TRUST_SCHEMA_VERSION,
        profile: "personal",
        revision: 0,
        updatedAt: "2026-12-18T00:00:00.000Z",
      },
      profile: "personal",
      bundleDigest: DIGEST_A,
    }),
  ).toMatchObject({ ok: false, code: "UNTRUSTED_BUNDLE" });

  expect(
    verifyBundleTrust({
      trust: trustRecord(),
      profile: "personal",
      bundleDigest: DIGEST_A,
    }),
  ).toEqual({
    ok: true,
    source: "local-pin",
    revision: 1,
    digest: DIGEST_A,
  });

  expect(
    verifyBundleTrust({
      trust: trustRecord(),
      profile: "personal",
      bundleDigest: DIGEST_B,
    }),
  ).toMatchObject({ ok: false, code: "DIGEST_MISMATCH" });

  expect(
    verifyBundleTrust({
      trust: trustRecord({ revision: 1 }),
      profile: "personal",
      bundleDigest: DIGEST_A,
      appliedRevision: 2,
    }),
  ).toMatchObject({ ok: false, code: "REVISION_ROLLBACK" });

  const pinV2 = signBundlePin("personal", 2, DIGEST_B, owner.privateKey);
  expect(
    verifyBundleTrust({
      trust: trustRecord({ publicKey: owner.publicKey, revision: 1 }),
      profile: "personal",
      bundleDigest: DIGEST_B,
      pinBytes: encode(pinV2),
    }),
  ).toEqual({
    ok: true,
    source: "signed-pin",
    revision: 2,
    digest: DIGEST_B,
  });

  expect(
    verifyBundleTrust({
      trust: trustRecord({ revision: 1 }),
      profile: "personal",
      bundleDigest: DIGEST_A,
      pinBytes: encode(
        signBundlePin("personal", 1, DIGEST_A, owner.privateKey),
      ),
    }),
  ).toMatchObject({ ok: false, code: "PIN_UNVERIFIED" });

  expect(
    verifyBundleTrust({
      trust: trustRecord({ publicKey: owner.publicKey, revision: 1 }),
      profile: "personal",
      bundleDigest: DIGEST_A,
      pinBytes: encode(
        signBundlePin("personal", 1, DIGEST_A, other.privateKey),
      ),
    }),
  ).toMatchObject({ ok: false, code: "PIN_INVALID" });

  expect(
    verifyBundleTrust({
      trust: trustRecord({ publicKey: owner.publicKey, revision: 3 }),
      profile: "personal",
      bundleDigest: DIGEST_B,
      pinBytes: encode(pinV2),
    }),
  ).toMatchObject({ ok: false, code: "REVISION_ROLLBACK" });

  expect(
    verifyBundleTrust({
      trust: trustRecord({ publicKey: owner.publicKey, revision: 1 }),
      profile: "personal",
      bundleDigest: DIGEST_B,
      pinBytes: encode(pinV2),
      appliedRevision: 3,
    }),
  ).toMatchObject({ ok: false, code: "REVISION_ROLLBACK" });
});

test("bundle.pin.json is excluded from whole-bundle digest and passes secret scanning", () => {
  const owner = keypair();
  const encode = (text: string) => new TextEncoder().encode(text);
  const base = new Map<string, Uint8Array>([
    [
      "agent-config.yaml",
      encode(
        "schemaVersion: forge.agent-config/1\nprofile:\n  name: personal\n  dataRule: discount\n  harnesses: [claude]\n  instructions: [instructions/shared/behavior.md]\n",
      ),
    ],
    ["instructions/shared/behavior.md", encode("Be direct.\n")],
  ]);
  const withoutPin = compileBundle(base, yamlConfigCodec);
  expect(withoutPin.ok).toBe(true);
  if (!withoutPin.ok) return;
  const pin = signBundlePin(
    "personal",
    1,
    withoutPin.bundle.bundleDigest,
    owner.privateKey,
  );
  const withPin = compileBundle(
    new Map([...base, [PIN_PATH, encode(JSON.stringify(pin))]]),
    yamlConfigCodec,
  );
  expect(withPin.ok).toBe(true);
  if (!withPin.ok) return;
  expect(withPin.bundle.bundleDigest).toBe(withoutPin.bundle.bundleDigest);
});
