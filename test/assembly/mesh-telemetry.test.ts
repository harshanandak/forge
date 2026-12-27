import { expect, test } from "bun:test";
import { generateKeyPairSync, createHash, sign, verify } from "node:crypto";
import {
  encodeTelemetry,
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
function resign(patch: Record<string, unknown>) {
  const t = { ...local, ...patch };
  const data = Buffer.from(
    JSON.stringify([
      "forge-mesh-telemetry-v1",
      t.v,
      t.nodeId,
      t.role,
      t.keyId,
      t.seq,
      t.sampledAtMs,
      t.ttlMs,
      t.cpuPressurePct,
      t.freeMemoryMb,
      t.freeDiskMb,
    ]),
  );
  return { ...t, signature: sign(null, data, privateKey).toString("base64") };
}
const alphabet =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const alternate =
  local.signature.slice(0, 85) +
  alphabet.charAt(alphabet.indexOf(local.signature.charAt(85)) + 1) +
  "==";
test("alternate pad bits preserve the signed bytes", () => {
  expect(verifyTelemetry(resign({}), lookup, now, 0)).toEqual(local);
  expect(Buffer.from(alternate, "base64")).toEqual(
    Buffer.from(local.signature, "base64"),
  );
}, 5000);
test("reject non-string key identifiers before serialization", () => {
  expect(() =>
    encodeTelemetry(resign({ keyId: { toString: () => local.keyId } })),
  ).toThrow(invalid);
}, 5000);
for (const [name, value] of Object.entries({
  extra: { ...local, extra: true },
  missing: resign({ seq: undefined }),
  null: null,
  version: resign({ v: 2 }),
  unknown: signed({ nodeId: "unknown" }),
  keyId: resign({ keyId: "bad" }),
  role: signed({ role: "hub" }),
  relay: resign({ role: "relay" }),
  future: signed({ sampledAtMs: now + 60001 }),
  expired: signed({ sampledAtMs: now - 5000 }),
  fractionalLifetime: resign({ ttlMs: 5000.5 }),
  nonfinite: resign({ cpuPressurePct: NaN }),
  short: resign({ ttlMs: 4999 }),
  unlimited: resign({ ttlMs: 300001 }),
  fraction: resign({ seq: 1.2 }),
  overflow: resign({ seq: 2 ** 53 }),
  negative: resign({ cpuPressurePct: -1 }),
  pressure: resign({ cpuPressurePct: 101 }),
  memory: resign({ freeMemoryMb: -1 }),
  disk: resign({ freeDiskMb: Infinity }),
  signature: { ...local, signature: signed({ seq: 2 }).signature },
  noncanonical: { ...local, signature: alternate },
  negativeZero: resign({ freeDiskMb: -0 }),
  negativeZeroCpu: resign({ cpuPressurePct: -0 }),
  encoding: { ...local, signature: "bad" },
  timestamp: resign({ sampledAtMs: String(now) }),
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
  expect(table.get("one", NaN)).toBeUndefined();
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
const peer = signed({ nodeId: "two" });
function setup() {
  let sent = 0;
  const options = {
    enabled: true,
    local,
    peerId: peer.nodeId,
    lookup: () => lookup("one"),
    table: new TelemetryTable(),
    now: () => now,
  };
  const channel = {
    encrypted: true,
    exchange(_frame: Uint8Array): Promise<Uint8Array> {
      sent++;
      return Promise.resolve(encodeTelemetry(peer));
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
  expect(options.table.get("two", now)).toEqual(peer);
}, 5000);
for (const [name, reply] of Object.entries({
  reflection: JSON.stringify(local),
  thirdParty: JSON.stringify(signed({ nodeId: "three" })),
  duplicate: JSON.stringify(peer).replace("{", '{"seq":1,'),
  negativeZero: JSON.stringify(peer).replace(
    '"freeDiskMb":0',
    '"freeDiskMb":-0',
  ),
}))
  test(
    "reject exchange " + name,
    async () => {
      const { channel, options } = setup();
      channel.exchange = () => Promise.resolve(Buffer.from(reply));
      await expect(exchangeTelemetry(channel, options, signal)).rejects.toThrow(
        invalid,
      );
      for (const id of ["one", "two", "three"])
        expect(options.table.get(id, now)).toBeUndefined();
    },
    5000,
  );
test("refuse a connection to our own identity", async () => {
  const { channel, options, sent } = setup();
  options.peerId = local.nodeId;
  await expect(exchangeTelemetry(channel, options, signal)).rejects.toThrow(
    invalid,
  );
  expect(sent()).toBe(0);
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
          Promise.resolve(Buffer.from(JSON.stringify(peer).padEnd(4097)));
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
    platform: "linux" as const,
    availableMemory: () => 1048576,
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
  const reason = new Error("cancel sampling");
  control.abort(reason);
  await expect(pending).rejects.toBe(reason);
}, 5000);
for (const [label, patch] of Object.entries({
  empty: { cpus: () => [] },
  stalled: { cpus: () => source().cpus() },
  memory: { availableMemory: () => NaN },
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

test("Windows system time already includes interrupt time", async () => {
  const input = source();
  const cpus = () =>
    input.cpus().map((cpu) => ({
      ...cpu,
      times: { ...cpu.times, sys: cpu.times.user, irq: cpu.times.user },
    }));
  for (const [platform, expected] of [
    ["win32", 40],
    ["linux", 50],
  ] as const) {
    expect(
      (await sampleMeshTelemetry(".", signal, { ...input, platform, cpus }))
        .cpuPressurePct,
    ).toBe(expected);
  }
}, 5000);

for (const [label, max, usage, expected] of [
  ["fractional quota", "50000 100000", "100000", 80],
  ["unlimited", "max 100000", "100000", 25],
  ["invalid quota", "50000 0", "100000", 25],
  ["invalid usage", "50000 100000", "100000x", 25],
  ["missing usage", "50000 100000", undefined, 25],
] as const)
  test(
    "cgroup " + label,
    async () => {
      let tick = 0;
      const input = {
        ...source(),
        now: () => tick * 250,
        readCpuFile(file: string) {
          if (file === "cpu.max") return max;
          if (usage === undefined) throw new Error("missing");
          return `usage_usec ${tick++ ? usage : 0}\nuser_usec 0\n`;
        },
      };
      expect(
        (await sampleMeshTelemetry(".", signal, input)).cpuPressurePct,
      ).toBe(expected);
    },
    5000,
  );

test("one falling core hidden by another core's increase", async () => {
  const input = source();
  const cpus = () => {
    const cpu = input.cpus()[0]!;
    const tick = cpu.times.user;
    return [3 - tick, tick * 2].map((user) => ({
      ...cpu,
      times: { ...cpu.times, user },
    }));
  };
  await expect(
    sampleMeshTelemetry(".", signal, { ...input, cpus }),
  ).rejects.toThrow("UNAVAILABLE");
}, 5000);
