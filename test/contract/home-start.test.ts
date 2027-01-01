import { test, expect } from "bun:test";
import {
  decodeStartGrant,
  canonicalStartGrant,
  encodeStartGrant,
  verifyStartGrant,
  homeStartHash,
  parseHomeStart,
} from "../../src/contract/home-start.ts";
const action = {
  kind: "serve.up",
  project: "p",
  address: "::1",
  port: 65535,
  background: true,
  folderLabel: "repo",
  nonce: "a".repeat(64),
  deviceKeyId: "b".repeat(64),
  argsHash: "c".repeat(64),
} as const;
test("only exact start fields, safe labels and concrete literal addresses", () => {
  for (const key of ["project", "folderLabel"]) {
    for (const value of ["a".repeat(128), "two words"])
      expect(parseHomeStart({ ...action, [key]: value })).toBeDefined();
    for (const value of [
      "a".repeat(129),
      "x\ud800",
      " a",
      "a ",
      "a  b",
      ...[
        "\u2028",
        "\u2029",
        "\u3164",
        "\u2800",
        "\u00a0",
        "\u034f",
        "\uffa0",
      ].map((c) => "a" + c + "b"),
    ])
      expect(parseHomeStart({ ...action, [key]: value })).toBeUndefined();
  }
  expect(parseHomeStart(action)).toEqual(action);
  for (const patch of [
    { extra: false },
    { port: 0 },
    { port: 65536 },
    { port: 1.1 },
    { port: "1" },
    { background: 1 },
    { kind: "login" },
    { folderLabel: "x/y" },
    { folderLabel: "x\\y" },
    { nonce: "short" },
    { deviceKeyId: 1 },
    { argsHash: null },
    ...[
      "localhost",
      "0.0.0.0",
      "::",
      "[::]",
      "1.2.3.999",
      "::0",
      "127.1",
      "::ffff:0:0",
      "::ffff:0.0.0.0",
      "0:0:0:0:0:FFFF:0000:0000",
    ].map((address) => ({ address })),
    ...["\u200b", "\ufeff", "\u202e", "\n", "\u2066", "\u0000"].flatMap((c) => [
      { project: "p" + c },
      { folderLabel: c + "repo" },
    ]),
  ]) {
    expect(parseHomeStart({ ...action, ...patch })).toBeUndefined();
  }
}, 5000);
test("argument commitment binds the absolute folder and random salt", async () => {
  const salt = new Uint8Array(32);
  const hash = await homeStartHash(action, "/one/repo", salt);
  expect(hash).toMatch(/^[a-f0-9]{64}$/);
  for (const change of [
    { address: "127.0.0.1" },
    { port: 8787 },
    { background: false },
    { project: "another" },
    { deviceKeyId: "c".repeat(64) },
  ])
    expect(
      await homeStartHash({ ...action, ...change }, "/one/repo", salt),
    ).not.toBe(hash);
  expect(await homeStartHash(action, "/two/repo", salt)).not.toBe(hash);
  expect(await homeStartHash(action, "/one/repo")).not.toBe(hash);
  await expect(homeStartHash(action, "repo")).rejects.toThrow();
}, 5000);
test("grant binds all expectations and timestamps under Ed25519 for at most sixty seconds", async () => {
  const keys = () =>
    crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ]) as Promise<CryptoKeyPair>;
  const { privateKey, publicKey } = await keys();
  const { nonce, argsHash } = action;
  const expected = {
    origin: "https://home.example",
    serviceProject: "service",
    ownerPrincipalId: "owner",
    ...action,
  };
  const g = { ...expected, issuedAt: 1000, expiresAt: 61000 };
  const sign = async (value: typeof g) =>
    new Uint8Array(
      await crypto.subtle.sign(
        "Ed25519",
        privateKey,
        canonicalStartGrant(value),
      ),
    );
  const sig = await sign(g);
  const raw = encodeStartGrant(g, sig);
  expect(await verifyStartGrant(raw, publicKey, expected, 1000)).toBe(true);
  expect(
    decodeStartGrant(JSON.stringify([g, btoa(String.fromCharCode(...sig))])),
  ).toBeUndefined();
  for (const now of [-59000, 999, 61000, 120999])
    expect(await verifyStartGrant(raw, publicKey, expected, now)).toBe(true);
  for (const now of [-59001, 121000, NaN])
    expect(await verifyStartGrant(raw, publicKey, expected, now)).toBe(false);
  expect(
    await verifyStartGrant(raw, (await keys()).publicKey, expected, 2000),
  ).toBe(false);
  for (const patch of [
    { project: "q" },
    { serviceProject: "other" },
    { address: "127.0.0.1" },
    { port: 8000 },
    { background: false },
    { folderLabel: "other" },
    { nonce: argsHash },
    { deviceKeyId: nonce },
    { argsHash: nonce },
    { origin: "https://other.example" },
    { ownerPrincipalId: "other" },
    { issuedAt: 1001 },
    { expiresAt: 60999 },
  ]) {
    const changed = { ...g, ...patch };
    expect(
      await verifyStartGrant(
        encodeStartGrant(changed, sig),
        publicKey,
        changed,
        2000,
      ),
    ).toBe(false);
    if (!("issuedAt" in patch || "expiresAt" in patch))
      expect(await verifyStartGrant(raw, publicKey, changed, 2000)).toBe(false);
  }
  for (const changed of [
    { ...g, expiresAt: 61001 },
    { ...g, extra: true },
  ])
    expect(
      await verifyStartGrant(
        encodeStartGrant(changed, await sign(changed)),
        publicKey,
        expected,
        2000,
      ),
    ).toBe(false);
}, 5000);
