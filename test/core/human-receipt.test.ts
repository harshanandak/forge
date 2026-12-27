import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  signHumanReceipt,
  verifyHumanReceipt,
  type HumanApproval,
} from "../../src/core/trust/human-receipt.ts";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519");
const keyId = createHash("sha256")
  .update(publicKey.export({ format: "der", type: "spki" }).subarray(-32))
  .digest("hex");
const trusted = new Map([[keyId, publicKey]]);
const now = 1_800_000_000_000;
const approval: HumanApproval = {
  requestId: "req",
  op: "trust.admit",
  deviceId: "device",
  projectId: "project",
  digest: "sha256:" + "a".repeat(64),
  effects: ["a", "b"],
};
const input = { ...approval, issuedAt: now, expiresAt: now + 900_000 };
const receipt = signHumanReceipt(input, privateKey);
function check(
  value: unknown,
  expected = approval,
  time = now,
  keys = trusted,
  revoked = new Set<string>(),
) {
  return verifyHumanReceipt(value, expected, keys, revoked, time);
}
function signed(
  changes: Partial<typeof input> = {},
  label = "forge.human-approval.v1",
  signer = privateKey,
) {
  const r = { ...input, ...changes };
  const bytes = Buffer.from(
    JSON.stringify([
      label,
      r.requestId,
      r.op,
      r.deviceId,
      r.projectId,
      r.digest,
      r.effects,
      r.issuedAt,
      r.expiresAt,
      keyId,
    ]),
  );
  return {
    ...receipt,
    ...r,
    keyId,
    signature: sign(null, bytes, signer).toString("base64url"),
  };
}
test("exact wire format and signature verify without establishing single use or clock rollback protection", () => {
  expect(receipt).toEqual({
    ...signed(),
    schemaVersion: "forge.human-approval/1",
  });
  expect(check(receipt)).toEqual({ ok: true, receipt });
  expect(check(receipt, approval, now - 60_000).ok).toBe(true);
  expect(check(receipt, approval, input.expiresAt - 1).ok).toBe(true);
  expect(
    check(signed({ projectId: null }), { ...approval, projectId: null }).ok,
  ).toBe(true);
}, 5000);

const changes = {
  schemaVersion: "forge.human-approval/2",
  requestId: "other",
  op: "other",
  deviceId: "other",
  projectId: "other",
  digest: "sha256:" + "b".repeat(64),
  effects: ["b"],
  issuedAt: now + 1,
  expiresAt: now + 100,
  keyId: "0".repeat(64),
  signature: "A".repeat(86),
};
for (const [field, value] of Object.entries(changes)) {
  test(
    "rejects altered " + field,
    () => {
      expect(check({ ...receipt, [field]: value }).ok).toBe(false);
      const copy: Record<string, unknown> = { ...receipt };
      delete copy[field];
      expect(check(copy)).toEqual({ ok: false, reason: "malformed" });
      expect(check({ ...copy, [field]: true })).toEqual({
        ok: false,
        reason: "malformed",
      });
    },
    5000,
  );
}
for (const field of Object.keys(approval) as (keyof HumanApproval)[]) {
  test(
    "binds current " + field,
    () => {
      const changed = { ...approval, [field]: changes[field] };
      expect(check(signed(changed))).toEqual({ ok: false, reason: "mismatch" });
      expect(check({ ...receipt, ...changed }, changed)).toEqual({
        ok: false,
        reason: "signature",
      });
    },
    5000,
  );
}
for (const [name, effects] of [
  ["added", ["a", "b", "c"]],
  ["removed", ["a"]],
  ["reordered", ["b", "a"]],
] as const) {
  test(
    name + " effect",
    () => {
      expect(check(receipt, { ...approval, effects }).ok).toBe(false);
      expect(check(signed({ effects })).ok).toBe(false);
    },
    5000,
  );
}
const many = Array.from({ length: 65 }, (_, i) => String(i).padStart(2, "0"));
const invalid: Record<string, unknown> = {
  null: null,
  array: [],
  extra: { ...receipt, x: 1 },
  symbol: { ...receipt, [Symbol()]: 1 },
  "__proto__ field": { ...receipt, ["__proto__"]: null },
  "custom prototype": Object.setPrototypeOf(
    { ...receipt },
    { x: true },
  ) as unknown,
  "throwing proxy": new Proxy(receipt, {
    ownKeys() {
      throw Error();
    },
  }),
  "bad digest": signed({ digest: "sha256:" + "z".repeat(64) }),
  "bad key id": { ...receipt, keyId: "z".repeat(64) },
  "empty id": signed({ requestId: "" }),
  "long id": signed({ deviceId: "a".repeat(257) }),
  "long effect": signed({ effects: ["a".repeat(257)] }),
  "too many effects": signed({ effects: many }),
  "total UTF-8 bytes": signed({
    effects: many.slice(0, 40).map((s) => s + "界".repeat(200)),
  }),
  repeated: signed({ effects: ["a", "a"] }),
  unsorted: signed({ effects: ["b", "a"] }),
  "non-string effect": { ...receipt, effects: [1] },
  "extra array field": {
    ...receipt,
    effects: Object.assign(["a", "b"], { extra: true }),
  },
  "sparse array": { ...receipt, effects: Array(2) },
  "unsafe expiry": signed({ expiresAt: Number.MAX_SAFE_INTEGER + 1 }),
  "fractional issue": signed({ issuedAt: now + 0.5 }),
  "padded signature": { ...receipt, signature: receipt.signature + "==" },
  "trailing data": { ...receipt, signature: receipt.signature + "A" },
  "short signature": { ...receipt, signature: receipt.signature.slice(1) },
  "noncanonical bits": {
    ...receipt,
    signature: receipt.signature.slice(0, -1) + "B",
  },
  "wrong alphabet": { ...receipt, signature: "/" + receipt.signature.slice(1) },
};
for (const [name, value] of Object.entries(invalid)) {
  test(
    "malformed " + name,
    () => {
      expect(check(value)).toEqual({ ok: false, reason: "malformed" });
    },
    5000,
  );
}
test("never invokes receipt or effect accessors", () => {
  let reads = 0;
  const getter = {
    enumerable: true,
    get() {
      reads++;
      return "a";
    },
  };
  expect(check(Object.defineProperty({ ...receipt }, "op", getter)).ok).toBe(
    false,
  );
  expect(
    check({ ...receipt, effects: Object.defineProperty(["a", "b"], 0, getter) })
      .ok,
  ).toBe(false);
  expect(reads).toBe(0);
}, 5000);
test("unknown key", () => {
  expect(check(receipt, approval, now, new Map())).toEqual({
    ok: false,
    reason: "unknown-key",
  });
}, 5000);
test("revoked key", () => {
  expect(check(receipt, approval, now, trusted, new Set([keyId]))).toEqual({
    ok: false,
    reason: "revoked",
  });
}, 5000);
test("non-Ed25519 key", () => {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  expect(
    check(receipt, approval, now, new Map([[keyId, pair.publicKey]])),
  ).toEqual({ ok: false, reason: "key-type" });
  expect(() => signHumanReceipt(input, pair.privateKey)).toThrow();
}, 5000);
test("private key cannot serve as public pin", () => {
  expect(check(receipt, approval, now, new Map([[keyId, privateKey]]))).toEqual(
    { ok: false, reason: "key-type" },
  );
}, 5000);
test("key id must identify the actual trusted signer", () => {
  const second = signHumanReceipt(input, other.privateKey);
  const forged = signed({}, undefined, other.privateKey);
  expect(
    check(
      forged,
      approval,
      now,
      new Map([...trusted, [second.keyId, other.publicKey]]),
    ),
  ).toEqual({ ok: false, reason: "signature" });
  expect(
    check(forged, approval, now, new Map([[keyId, other.publicKey]])),
  ).toEqual({ ok: false, reason: "unknown-key" });
}, 5000);
test("different signing domain", () => {
  expect(check(signed({}, "forge.scope-binding.v1"))).toEqual({
    ok: false,
    reason: "signature",
  });
}, 5000);
test("unsafe clock", () => {
  expect(check(receipt, approval, NaN)).toEqual({
    ok: false,
    reason: "malformed",
  });
}, 5000);
test("expired at boundary", () => {
  expect(check(receipt, approval, input.expiresAt)).toEqual({
    ok: false,
    reason: "expired",
  });
}, 5000);
test("future beyond skew", () => {
  expect(check(receipt, approval, now - 60001)).toEqual({
    ok: false,
    reason: "future",
  });
}, 5000);
for (const duration of [-1, 0, 900001]) {
  test(
    "invalid lifetime " + duration,
    () => {
      expect(check(signed({ expiresAt: now + duration }))).toEqual({
        ok: false,
        reason: "lifetime",
      });
    },
    5000,
  );
}
test("signer refuses invalid fields, lifetime and a public key", () => {
  expect(() =>
    signHumanReceipt({ ...input, effects: ["b", "a"] }, privateKey),
  ).toThrow();
  expect(() =>
    signHumanReceipt({ ...input, expiresAt: now }, privateKey),
  ).toThrow();
  expect(() => signHumanReceipt(input, publicKey)).toThrow();
}, 5000);
test("rejects negative times and non-array effects", () => {
  for (const value of [
    signed({ issuedAt: -1 }),
    { ...receipt, effects: { "0": "a", "1": "b", length: 2 } },
  ]) {
    expect(check(value)).toEqual({ ok: false, reason: "malformed" });
  }
}, 5000);
test("returns detached verified data", () => {
  const source = signed({ effects: ["a", "b"] });
  const result = check(source);
  if (!result.ok) throw Error(result.reason);
  Object.assign(source.effects, { 0: "changed" });
  expect(result.receipt).toEqual(receipt);
}, 5000);
