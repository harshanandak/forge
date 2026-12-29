import { expect, setDefaultTimeout, test } from "bun:test";
import { createHmac, generateKeyPairSync } from "node:crypto";
import {
  joinTranscript,
  makeJoinLine,
  readJoinClaim,
  readJoinLine,
  readJoinReply,
  type JoinPeer,
} from "../../src/assembly/mesh-join-codec.ts";

setDefaultTimeout(5000);
const key = () =>
  generateKeyPairSync("ed25519")
    .publicKey.export({ type: "spki", format: "pem" })
    .toString()
    .trim();
const inviter: JoinPeer = { nodeId: "home", role: "hub", publicKeyPem: key() };
const body: JoinPeer = {
  nodeId: "laptop",
  role: "worker",
  publicKeyPem: key(),
  lan: { host: "127.0.0.1", port: 443 },
};
const input = { inviter, addresses: ["localhost", "::1"], port: 443 };
const line = makeJoinLine(input);
const encode = (value: unknown) => Buffer.from(JSON.stringify(value));
const raw = JSON.parse(
  Buffer.from(line.split(".")[1]!, "base64url").toString(),
) as { secret: string };
const pack = (value: unknown) =>
  "forge-join/2." + encode(value).toString("base64url");
const binding = Buffer.alloc(32, 1).toString("base64url");
const nonce = Buffer.alloc(32, 2);
const transcript = joinTranscript(binding, inviter, nonce, body);
const invite = readJoinLine(line);
const mac = invite.authenticate(transcript);
const claim = { body, signature: Buffer.alloc(64).toString("base64url"), mac };

test("one paste carries the full identity and fresh 256-bit secret", () => {
  expect(line).not.toMatch(/\s/);
  expect(makeJoinLine(input) === line).toBe(false);
  expect(Buffer.from(raw.secret, "base64url")).toHaveLength(32);
  expect(JSON.parse(JSON.stringify(invite))).toEqual(input);
  expect(() => readJoinLine(line.replace("/2.", "/1."))).toThrow(
    "Unsupported forge-join version",
  );
});
test("invalid invites and decoder errors never echo the secret", () => {
  for (const change of [
    { port: 0 },
    { port: 65536 },
    { addresses: [] },
    { addresses: [":::"] },
    { addresses: ["fe80::1%eth0"] },
    { addresses: ["999.0.0.1"] },
    { addresses: ["a\nb"] },
    { secret: "abc" },
    { inviter: { ...inviter, publicKeyPem: "bad" } },
    { extra: true },
  ]) {
    expect(() => readJoinLine(pack({ ...raw, ...change }))).toThrow(
      /^Invalid join data$/,
    );
  }
  for (const bad of [
    line + "=",
    line + " ",
    line.repeat(50),
    "forge-join/2." + Buffer.from(raw.secret).toString("base64url"),
  ]) {
    expect(() => readJoinLine(bad)).toThrow(/^Invalid join data$/);
  }
});
test("HMAC binds both keys, TLS channel, nonce, name and routes", () => {
  expect(
    mac ===
      createHmac("sha256", Buffer.from(raw.secret, "base64url"))
        .update(transcript)
        .digest("base64url"),
  ).toBe(true);
  expect(invite.matches(transcript, mac)).toBe(true);
  expect(readJoinLine(makeJoinLine(input)).matches(transcript, mac)).toBe(
    false,
  );
  for (const altered of [
    joinTranscript(
      Buffer.alloc(32).toString("base64url"),
      inviter,
      nonce,
      body,
    ),
    joinTranscript(binding, { ...inviter, publicKeyPem: key() }, nonce, body),
    joinTranscript(binding, inviter, Buffer.alloc(32), body),
    ...[
      { publicKeyPem: key() },
      { nodeId: "other" },
      { lan: { host: "other", port: 443 } },
    ].map((change) =>
      joinTranscript(binding, inviter, nonce, { ...body, ...change }),
    ),
  ])
    expect(invite.matches(altered, mac)).toBe(false);
});
test("claims have one encoding and exact signature and tag lengths", () => {
  expect(readJoinClaim(encode(claim))).toEqual(claim);
  for (const bad of [
    { ...claim, mac: "x" },
    { ...claim, signature: "x" },
    { ...claim, extra: true },
    { request: "mesh" },
  ])
    expect(() => readJoinClaim(encode(bad))).toThrow();
  expect(() =>
    readJoinClaim(Buffer.from(" " + encode(claim).toString())),
  ).toThrow();
});
test("untrusted peers cannot supply control characters or local SSH settings", () => {
  for (const change of [
    { nodeId: "a\u0000b" },
    { nodeId: "a\u200bb" },
    { nodeId: "lаptop" },
    { nodeId: "a b" },
    { nodeId: "a\u202eb" },
    { role: "off" },
    {
      ssh: {
        destination: "a",
        sshPort: 22,
        servePort: 443,
        knownHostsFile: "a",
      },
    },
  ]) {
    expect(() =>
      readJoinClaim(encode({ ...claim, body: { ...body, ...change } })),
    ).toThrow();
  }
});
test("only known replies with exact fields are accepted", () => {
  for (const reply of [
    { status: "pending" },
    { status: "refused", reason: "used" },
  ] as const)
    expect(readJoinReply(encode(reply))).toEqual(reply);
  for (const bad of [
    { status: "pending", peer: body },
    { status: "refused", reason: "other" },
    { status: "done" },
    { status: "done", peer: inviter },
    { status: "unknown" },
  ])
    expect(() => readJoinReply(encode(bad))).toThrow();
});
test("duplicate keys are refused even when both values agree", () => {
  const duplicate = (value: unknown, field: string) =>
    Buffer.from(JSON.stringify(value).replace(field, field + "," + field));
  expect(() =>
    readJoinLine(
      "forge-join/2." + duplicate(raw, '"port":443').toString("base64url"),
    ),
  ).toThrow();
  expect(() => readJoinClaim(duplicate(claim, '"nodeId":"laptop"'))).toThrow();
  expect(() =>
    readJoinReply(duplicate({ status: "pending" }, '"status":"pending"')),
  ).toThrow();
});
test("X25519 and RSA cannot stand in for Ed25519", () => {
  for (const { publicKey } of [
    generateKeyPairSync("x25519"),
    generateKeyPairSync("rsa", { modulusLength: 2048 }),
  ]) {
    const publicKeyPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString()
      .trim();
    expect(() =>
      readJoinLine(pack({ ...raw, inviter: { ...inviter, publicKeyPem } })),
    ).toThrow();
    expect(() =>
      readJoinClaim(encode({ ...claim, body: { ...body, publicKeyPem } })),
    ).toThrow();
  }
});

test("small order and noncanonical Ed25519 keys cannot pair", () => {
  for (const rawKey of [Buffer.alloc(32), Buffer.alloc(32, 255)]) {
    const publicKeyPem =
      "-----BEGIN PUBLIC KEY-----\n" +
      Buffer.concat([
        Buffer.from("302a300506032b6570032100", "hex"),
        rawKey,
      ]).toString("base64") +
      "\n-----END PUBLIC KEY-----";
    expect(() =>
      makeJoinLine({ ...input, inviter: { ...inviter, publicKeyPem } }),
    ).toThrow();
    expect(() =>
      readJoinClaim(encode({ ...claim, body: { ...body, publicKeyPem } })),
    ).toThrow();
  }
});
