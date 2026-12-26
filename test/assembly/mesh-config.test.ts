import { test, expect, afterEach } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  chmodSync,
  linkSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  validateMeshNodeConfig,
  defaultMeshNodeConfig,
  resolvePinnedPeer,
} from "../../src/contract/mesh-config.ts";
import {
  readMeshNodeConfig,
  writeMeshNodeConfig,
} from "../../src/assembly/mesh-config.ts";

const pair = generateKeyPairSync("ed25519");
const peer = {
  nodeId: "other",
  role: "worker",
  publicKeyPem: pair.publicKey.export({ format: "pem", type: "spki" }),
  lan: { host: "host", port: 1 },
  tailscale: { machine: "machine", port: 65535 },
  ssh: {
    destination: "dest",
    sshPort: 22,
    servePort: 1234,
    knownHostsFile: "hosts",
  },
};
const config = {
  v: 1,
  enabled: true,
  nodeId: "self",
  role: "hub",
  peers: [peer],
};
let root: string;
function folder() {
  root = mkdtempSync(join(tmpdir(), "mesh-"));
  return root;
}
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});
test("missing file creates nothing", () => {
  const path = join(folder(), "missing");
  expect(readMeshNodeConfig(path)).toEqual(defaultMeshNodeConfig());
  expect(existsSync(path)).toBe(false);
}, 5000);
for (const role of ["hub", "worker"])
  test(
    role + " round trip",
    () => {
      const value = validateMeshNodeConfig({ ...config, role });
      writeMeshNodeConfig(folder(), value);
      const read = readMeshNodeConfig(root);
      expect(read).toEqual(value);
      expect(
        resolvePinnedPeer(read, "other")?.publicKey.asymmetricKeyType,
      ).toBe("ed25519");
    },
    5000,
  );
test(
  "disabled config resolves no peer",
  () =>
    expect(
      resolvePinnedPeer(
        validateMeshNodeConfig({ ...config, enabled: false }),
        "other",
      ),
    ).toBeUndefined(),
  5000,
);
for (const [label, patch] of Object.entries({
  version: { v: 2 },
  unknown: { extra: true },
  constructor: { constructor: 1 },
  prototype: { ["__proto__"]: 1 },
  off: { role: "off" },
  relay: { role: "relay" },
  identity: { nodeId: undefined },
  duplicate: { peers: [peer, peer] },
  self: { nodeId: "other" },
  limit: {
    peers: Array.from({ length: 65 }, (_, i) => ({
      ...peer,
      nodeId: String(i),
    })),
  },
  interval: { telemetry: { intervalMs: 4999 } },
  ttl: { telemetry: { ttlMs: 300001 } },
  transport: { transports: { lan: { extra: 1 } } },
  transports: { transports: { extra: 1 } },
  telemetry: { telemetry: { extra: 1 } },
  flag: { enabled: 1 },
}))
  test(
    "reject config " + label,
    () => {
      expect(() => validateMeshNodeConfig({ ...config, ...patch })).toThrow(
        "INPUT_INVALID",
      );
    },
    5000,
  );
for (const [label, patch] of Object.entries({
  unknown: { extra: true },
  relay: { role: "relay" },
  private: {
    publicKeyPem: pair.privateKey.export({ format: "pem", type: "pkcs8" }),
  },
  algorithm: {
    publicKeyPem: generateKeyPairSync("x25519").publicKey.export({
      format: "pem",
      type: "spki",
    }),
  },
  malformed: { publicKeyPem: "bad" },
  lan: { lan: { ...peer.lan, port: 0 } },
  tailscale: { tailscale: { ...peer.tailscale, port: 65536 } },
  ssh: { ssh: { ...peer.ssh, sshPort: 0 } },
  serve: { ssh: { ...peer.ssh, servePort: 65536 } },
  nested: { ssh: { ...peer.ssh, extra: 1 } },
}))
  test(
    "reject peer " + label,
    () => {
      expect(() =>
        validateMeshNodeConfig({ ...config, peers: [{ ...peer, ...patch }] }),
      ).toThrow("INPUT_INVALID");
    },
    5000,
  );
for (const kind of ["symlink", "directory", "oversize", "json", "shape"])
  test(
    "reject file " + kind,
    () => {
      const path = join(folder(), "mesh-node.json");
      if (kind === "directory") mkdirSync(path);
      else if (kind === "symlink") symlinkSync(root, path, "junction");
      else
        writeFileSync(
          path,
          kind === "oversize"
            ? '{"v":1}'.padEnd(65537)
            : kind === "json"
              ? "{"
              : "{}",
        );
      expect(() => readMeshNodeConfig(root)).toThrow("INPUT_INVALID");
    },
    5000,
  );

for (const kind of ["group", "world", "folder", "hardlink"])
  test.skipIf(process.platform === "win32")(
    "reject nonprivate config " + kind,
    () => {
      writeMeshNodeConfig(folder(), config);
      const path = join(root, "mesh-node.json");
      if (kind === "folder") chmodSync(root, 0o750);
      else if (kind === "hardlink") linkSync(path, join(root, "alias"));
      else chmodSync(path, kind === "group" ? 0o620 : 0o604);
      expect(() => readMeshNodeConfig(root)).toThrow("INPUT_INVALID");
    },
    5000,
  );

test("reject invalid UTF-8 inside a valid JSON string", () => {
  writeMeshNodeConfig(folder(), config);
  const bytes = Buffer.from(JSON.stringify(config));
  bytes[bytes.indexOf("hosts")] = 255;
  writeFileSync(join(root, "mesh-node.json"), bytes);
  expect(() => readMeshNodeConfig(root)).toThrow("INPUT_INVALID");
}, 5000);
