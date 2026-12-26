import { expect, test } from "bun:test";
import { generateKeyPairSync, createHash, verify } from "node:crypto";
import {
  signTelemetry,
  nextTelemetrySeq,
  verifyTelemetry,
  type Sample,
} from "../../src/contract/mesh-telemetry.ts";
import {
  TelemetryTable,
  exchangeTelemetry,
} from "../../src/assembly/mesh-telemetry-exchange.ts";
import { sampleMeshTelemetry } from "../../src/assembly/mesh-telemetry-sampler.ts";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const now = 100000;
const sample: Sample = {
  nodeId: "one",
  role: "worker",
  seq: now,
  sampledAtMs: now,
  ttlMs: 5000,
  cpuPressurePct: 30,
  freeMemoryMb: 400,
  freeDiskMb: 0,
};
const signed = (patch: Partial<Sample> = {}) =>
  signTelemetry({ ...sample, ...patch }, privateKey);
const local = signed();
const lookup = (id: string) =>
  id === "one" ? { role: sample.role, publicKey } : undefined;
const invalid = "MESH_TELEMETRY_INVALID";
test("canonical array and SPKI digest interoperate", () => {
  const digest =
    "sha256:" +
    createHash("sha256")
      .update(publicKey.export({ type: "spki", format: "der" }))
      .digest("hex");
  expect(local.keyId).toBe(digest);
  expect(
    verify(
      null,
      Buffer.from(
        JSON.stringify([
          "forge-mesh-telemetry-v1",
          1,
          "one",
          "worker",
          digest,
          now,
          now,
          5000,
          30,
          400,
          0,
        ]),
      ),
      publicKey,
      Buffer.from(local.signature, "base64"),
    ),
  ).toBe(true);
}, 5000);
for (const [name, value] of Object.entries({
  extra: { ...local, extra: true },
  missing: { ...local, seq: undefined },
  null: null,
  version: { ...local, v: 2 },
  unknown: signed({ nodeId: "unknown" }),
  keyId: { ...local, keyId: "bad" },
  role: signed({ role: "hub" }),
  relay: { ...local, role: "relay" },
  future: signed({ sampledAtMs: now + 60001 }),
  expired: signed({ sampledAtMs: now - 5000 }),
  short: { ...local, ttlMs: 4999 },
  unlimited: { ...local, ttlMs: 300001 },
  fraction: { ...local, seq: 1.2 },
  overflow: { ...local, seq: 2 ** 53 },
  negative: { ...local, cpuPressurePct: -1 },
  pressure: { ...local, cpuPressurePct: 101 },
  memory: { ...local, freeMemoryMb: -1 },
  disk: { ...local, freeDiskMb: Infinity },
  signature: { ...local, signature: signed({ seq: 2 }).signature },
  encoding: { ...local, signature: "bad" },
  timestamp: { ...local, sampledAtMs: "0" },
}))
  test(
    "reject telemetry " + name,
    () => {
      expect(() => verifyTelemetry(value, lookup, now, 0)).toThrow(invalid);
    },
    5000,
  );
test("wrong pinned key", () => {
  expect(() =>
    verifyTelemetry(
      local,
      () => ({
        role: "worker",
        publicKey: generateKeyPairSync("ed25519").publicKey,
      }),
      now,
      0,
    ),
  ).toThrow(invalid);
}, 5000);
test("non Ed25519 signer", () => {
  expect(() =>
    signTelemetry(sample, generateKeyPairSync("x25519").privateKey),
  ).toThrow(invalid);
}, 5000);
test("replay after sender restart and clock rollback", () => {
  const table = new TelemetryTable();
  table.accept(local, lookup, now);
  expect(() => table.accept(local, lookup, now)).toThrow(invalid);
  expect(nextTelemetrySeq(now, now - 1)).toBe(now + 1);
  const seq = nextTelemetrySeq(0, now + 2);
  table.accept(signed({ seq }), lookup, now + 2);
  expect(table.get("one", now + 2)?.seq).toBe(now + 2);
}, 5000);
test("expiry retains sequence against older live samples", () => {
  const table = new TelemetryTable();
  table.accept(local, lookup, now);
  expect(table.get("one", now + 5000)).toBeUndefined();
  expect(() =>
    table.accept(signed({ seq: now - 1, ttlMs: 300000 }), lookup, now + 5000),
  ).toThrow(invalid);
}, 5000);
test("bad signature cannot advance sequence", () => {
  const table = new TelemetryTable();
  expect(() => table.accept({ ...local, seq: now + 1 }, lookup, now)).toThrow(
    invalid,
  );
  table.accept(local, lookup, now);
  expect(table.get("one", now)).toEqual(local);
}, 5000);
test("peer cap retains all 256 peers", () => {
  const table = new TelemetryTable();
  const anyPeer = () => lookup("one");
  for (let i = 0; i < 256; i++)
    table.accept(signed({ nodeId: String(i) }), anyPeer, now);
  expect(() => table.accept(local, anyPeer, now)).toThrow(invalid);
  table.accept(signed({ nodeId: "0", seq: now + 1 }), anyPeer, now);
  expect(table.get("0", now)?.seq).toBe(now + 1);
}, 5000);
const signal = new AbortController().signal;
function setup() {
  let sent = 0;
  const options = {
    enabled: true,
    local,
    lookup,
    table: new TelemetryTable(),
    now: () => now,
  };
  const channel = {
    encrypted: true,
    exchange(frame: Uint8Array) {
      sent++;
      return Promise.resolve(frame);
    },
  };
  return { options, channel, sent: () => sent };
}
test("disabled sends nothing", async () => {
  const { channel, options, sent } = setup();
  await exchangeTelemetry(channel, { ...options, enabled: false }, signal);
  expect(sent()).toBe(0);
}, 5000);
test("encrypted exchange", async () => {
  const { channel, options } = setup();
  await exchangeTelemetry(channel, options, signal);
  expect(options.table.get("one", now)).toEqual(local);
}, 5000);
for (const kind of [
  "unencrypted",
  "oversized send",
  "oversized reply",
  "bad JSON",
])
  test(
    "reject " + kind,
    async () => {
      const { channel, options, sent } = setup();
      if (kind === "unencrypted") channel.encrypted = false;
      if (kind === "oversized send")
        options.local = signed({ nodeId: "a".repeat(4096) });
      if (kind === "oversized reply")
        channel.exchange = () =>
          Promise.resolve(Buffer.from(JSON.stringify(local).padEnd(4097)));
      if (kind === "bad JSON")
        channel.exchange = () => Promise.resolve(Buffer.from("{"));
      await expect(exchangeTelemetry(channel, options, signal)).rejects.toThrow(
        invalid,
      );
      expect(sent()).toBe(0);
      expect(options.table.get("one", now)).toBeUndefined();
    },
    5000,
  );
function source(bavail = 0n) {
  let tick = 0;
  return {
    cpus() {
      tick++;
      return [
        {
          model: "cpu",
          speed: 1,
          times: { idle: tick * 3, user: tick, sys: 0, irq: 0, nice: 0 },
        },
      ];
    },
    freemem: () => 1048576,
    disk() {
      return Promise.resolve({ blocks: 2n ** 44n, bavail, bsize: 4096n });
    },
  };
}
for (const [label, blocks] of [
  ["full disk", 0n],
  ["multi-TB disk", 2n ** 32n],
] as const)
  test(
    label,
    async () => {
      expect(await sampleMeshTelemetry(".", signal, source(blocks))).toEqual({
        cpuPressurePct: 25,
        freeMemoryMb: 1,
        freeDiskMb: Number(blocks / 256n),
      });
    },
    5000,
  );
test("abort during CPU sampling", async () => {
  const control = new AbortController();
  const pending = sampleMeshTelemetry(".", control.signal, source());
  control.abort();
  await expect(pending).rejects.toThrow();
}, 5000);
for (const [label, patch] of Object.entries({
  empty: { cpus: () => [] },
  stalled: { cpus: () => source().cpus() },
  memory: { freemem: () => NaN },
  negative: source(-1n),
  impossible: source(2n ** 45n),
  failure: {
    disk: () => {
      return Promise.reject(new Error("failed"));
    },
  },
}))
  test(
    "unavailable " + label,
    async () => {
      await expect(
        sampleMeshTelemetry(".", signal, { ...source(), ...patch }),
      ).rejects.toThrow("UNAVAILABLE");
    },
    5000,
  );
test("extra outbound fields never reach the channel", async () => {
  const { options, channel, sent } = setup();
  const extra = { ...local, extra: true };
  await expect(
    exchangeTelemetry(channel, { ...options, local: extra }, signal),
  ).rejects.toThrow(invalid);
  expect(sent()).toBe(0);
}, 5000);
