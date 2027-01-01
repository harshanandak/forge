import { test, expect, afterEach, spyOn } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import * as fs from "node:fs";
import {
  existsSync,
  chmodSync,
  linkSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  mkdirSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import * as windowsAcl from "../../src/adapters/process/windows-acl.ts";
import * as durableIo from "../../src/adapters/fs/durable-io.ts";
import {
  validateMeshNodeConfig,
  defaultMeshNodeConfig,
  resolvePinnedPeer,
} from "../../src/contract/mesh-config.ts";
import {
  readLiveMeshNodeConfig,
  readMeshNodeConfig,
  writeMeshNodeConfig,
} from "../../src/assembly/mesh-config.ts";

const pair = generateKeyPairSync("ed25519");
const peerPem = pair.publicKey.export({ format: "pem", type: "spki" });
const peer = {
  nodeId: "other",
  role: "worker",
  publicKeyPem: peerPem,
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
function deviceDir() {
  return join(folder(), "device");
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
      const dir = deviceDir();
      const value = validateMeshNodeConfig({ ...config, role });
      writeMeshNodeConfig(dir, value);
      const read = readMeshNodeConfig(dir);
      expect(read).toEqual(value);
      expect(
        resolvePinnedPeer(read, "other")?.publicKey.asymmetricKeyType,
      ).toBe("ed25519");
    },
    5000,
  );
test("a second write replaces the saved config", () => {
  const dir = deviceDir();
  writeMeshNodeConfig(dir, config);
  writeMeshNodeConfig(dir, { ...config, role: "worker" });
  expect(readMeshNodeConfig(dir).role).toBe("worker");
}, 5000);
test("a key with spaces around it still resolves", () => {
  const dir = deviceDir();
  const publicKeyPem = `  ${peerPem}  `;
  writeMeshNodeConfig(dir, { ...config, peers: [{ ...peer, publicKeyPem }] });
  expect(
    resolvePinnedPeer(readMeshNodeConfig(dir), "other")?.publicKey
      .asymmetricKeyType,
  ).toBe("ed25519");
}, 5000);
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
  intervalFloat: { telemetry: { intervalMs: 15000.5 } },
  ttl: { telemetry: { ttlMs: 300001 } },
  ttlFloat: { telemetry: { ttlMs: 60000.5 } },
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
for (const [label, nodeId] of Object.entries({
  empty: "",
  padded: " self ",
  dash: "-oProxyCommand=x",
  nul: "a\0b",
  bell: "a\u0007b",
  del: "a\u007fb",
  c1: "a\u0085b",
  lf: "a\nb",
  cr: "a\rb",
  sep: "a\u2028b",
  nonString: 42,
}))
  test(
    "reject name " + label,
    () => {
      expect(() => validateMeshNodeConfig({ ...config, nodeId })).toThrow(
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
  pemExtraBefore: { publicKeyPem: `extra\n${peerPem}` },
  pemExtraAfter: { publicKeyPem: `${peerPem}extra\n` },
  pemSecondBlock: { publicKeyPem: `${peerPem}${peerPem}` },
  lan: { lan: { ...peer.lan, port: 0 } },
  lanFloat: { lan: { ...peer.lan, port: 1.5 } },
  tailscale: { tailscale: { ...peer.tailscale, port: 65536 } },
  tailscaleFloat: { tailscale: { ...peer.tailscale, port: 2.5 } },
  ssh: { ssh: { ...peer.ssh, sshPort: 0 } },
  sshFloat: { ssh: { ...peer.ssh, sshPort: 22.5 } },
  serve: { ssh: { ...peer.ssh, servePort: 65536 } },
  serveFloat: { ssh: { ...peer.ssh, servePort: 1234.5 } },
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
      const dir = deviceDir();
      writeMeshNodeConfig(dir, config);
      const path = join(dir, "mesh-node.json");
      if (kind === "directory" || kind === "symlink") unlinkSync(path);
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
      expect(() => readMeshNodeConfig(dir)).toThrow("INPUT_INVALID");
    },
    5000,
  );

for (const kind of ["symlink", "directory"])
  test(
    "reject write over " + kind,
    () => {
      const dir = deviceDir();
      writeMeshNodeConfig(dir, config);
      const path = join(dir, "mesh-node.json");
      unlinkSync(path);
      if (kind === "directory") mkdirSync(path);
      else symlinkSync(root, path, "junction");
      expect(() => writeMeshNodeConfig(dir, config)).toThrow("INPUT_INVALID");
    },
    5000,
  );

test("reject write into symlinked device folder", () => {
  const link = join(folder(), "link");
  symlinkSync(root, link, "junction");
  expect(() => writeMeshNodeConfig(link, config)).toThrow("INPUT_INVALID");
}, 5000);

test("reject oversized write", () => {
  const long = "a".repeat(2000);
  const peers = Array.from({ length: 35 }, (_, i) => ({
    ...peer,
    nodeId: "p" + i,
    ssh: { ...peer.ssh, knownHostsFile: long },
  }));
  expect(() => writeMeshNodeConfig(deviceDir(), { ...config, peers })).toThrow(
    "INPUT_INVALID",
  );
}, 5000);

test("reject duplicate JSON keys", () => {
  const dir = deviceDir();
  writeMeshNodeConfig(dir, config);
  writeFileSync(join(dir, "mesh-node.json"), '{"v":1,"v":1}');
  expect(() => readMeshNodeConfig(dir)).toThrow("INPUT_INVALID");
}, 5000);

test("file removed between check and open returns default config", () => {
  const dir = deviceDir();
  writeMeshNodeConfig(dir, config);
  const path = join(dir, "mesh-node.json");
  const spy = spyOn(durableIo, "readPrivateText").mockImplementationOnce(() => {
    unlinkSync(path);
    throw Object.assign(new Error("gone"), { code: "ENOENT" });
  });
  try {
    expect(readMeshNodeConfig(dir)).toEqual(defaultMeshNodeConfig());
  } finally {
    spy.mockRestore();
  }
}, 5000);

for (const kind of [
  "group",
  "groupRead",
  "world",
  "worldWrite",
  "folder",
  "hardlink",
])
  test.skipIf(process.platform === "win32")(
    "reject nonprivate config " + kind,
    () => {
      const dir = deviceDir();
      writeMeshNodeConfig(dir, config);
      const path = join(dir, "mesh-node.json");
      if (kind === "folder") {
        chmodSync(dir, 0o750);
        expect(() => writeMeshNodeConfig(dir, config)).toThrow("INPUT_INVALID");
      } else if (kind === "hardlink") linkSync(path, join(dir, "alias"));
      else
        chmodSync(
          path,
          kind === "group"
            ? 0o620
            : kind === "groupRead"
              ? 0o640
              : kind === "worldWrite"
                ? 0o602
                : 0o604,
        );
      expect(() => readMeshNodeConfig(dir)).toThrow("INPUT_INVALID");
    },
    5000,
  );

test("a crash between write and rename keeps the saved config", () => {
  const dir = deviceDir();
  writeMeshNodeConfig(dir, config);
  const spy = spyOn(durableIo, "replaceDurable").mockImplementationOnce(() => {
    throw new Error("stopped before rename");
  });
  try {
    expect(() =>
      writeMeshNodeConfig(dir, { ...config, role: "worker" }),
    ).toThrow("INPUT_INVALID");
  } finally {
    spy.mockRestore();
  }
  expect(readMeshNodeConfig(dir).role).toBe("hub");
}, 5000);

test("reject invalid UTF-8 inside a valid JSON string", () => {
  const dir = deviceDir();
  writeMeshNodeConfig(dir, config);
  const bytes = Buffer.from(JSON.stringify(config));
  bytes[bytes.indexOf("hosts")] = 255;
  writeFileSync(join(dir, "mesh-node.json"), bytes);
  expect(() => readMeshNodeConfig(dir)).toThrow("INPUT_INVALID");
}, 5000);

test("a listener reads the current settings when every open races a replacement", () => {
  const dir = deviceDir();
  writeMeshNodeConfig(dir, config);
  const expected = readMeshNodeConfig(dir);
  let replacement = expected;
  const open = durableIo.readPrivateText;
  const read = spyOn(durableIo, "readPrivateText").mockImplementation(
    (...args) => {
      writeMeshNodeConfig(dir, replacement);
      return open(...args);
    },
  );
  try {
    expect(readLiveMeshNodeConfig(dir)).toEqual(expected);
    replacement = { ...expected, peers: [] };
    expect(readLiveMeshNodeConfig(dir)).toEqual(replacement);
    expect(() => readMeshNodeConfig(dir)).toThrow("INPUT_INVALID");
  } finally {
    read.mockRestore();
  }
}, 5000);

test("a listener follows replacements that detach successive opens before fstat", () => {
  const dir = deviceDir();
  writeMeshNodeConfig(dir, config);
  const path = join(dir, "mesh-node.json");
  const open = fs.openSync;
  let detached = 0;
  const read = spyOn(fs, "openSync").mockImplementation((file, ...args) => {
    if (file !== path || detached === 3) return open(file, ...args);
    const fd = process.platform === "win32" ? undefined : open(file, ...args);
    try {
      detached++;
      writeMeshNodeConfig(dir, { ...config, peers: [] });
      if (fd === undefined) throw new Error("Private file refused");
      return fd;
    } catch (error) {
      if (fd !== undefined) fs.closeSync(fd);
      throw error;
    }
  });
  try {
    expect(readLiveMeshNodeConfig(dir).peers).toHaveLength(0);
    expect(detached).toBe(3);
  } finally {
    read.mockRestore();
  }
}, 5000);

for (const kind of ["revoked", "malformed", "oversized", "continuous"])
  test(
    "a listener rechecks settings replaced after verification: " + kind,
    () => {
      const dir = deviceDir();
      writeMeshNodeConfig(dir, config);
      const path = join(dir, "mesh-node.json");
      const open = durableIo.readPrivateText;
      let reads = 0;
      const read = spyOn(durableIo, "readPrivateText").mockImplementation(
        (...args) => {
          const text = open(...args);
          reads++;
          if (kind === "continuous") writeMeshNodeConfig(dir, config);
          else if (reads === 1) {
            if (kind === "revoked")
              writeMeshNodeConfig(dir, { ...config, peers: [] });
            else
              durableIo.writePrivateTextAtomic(
                path,
                kind === "malformed" ? "{" : " ".repeat(65537),
              );
          }
          return text;
        },
      );
      try {
        if (kind === "revoked")
          expect(readLiveMeshNodeConfig(dir).peers).toHaveLength(0);
        else if (kind === "continuous")
          expect(() => readLiveMeshNodeConfig(dir)).toThrow("UNAVAILABLE");
        else expect(() => readLiveMeshNodeConfig(dir)).toThrow("INPUT_INVALID");
        if (kind === "continuous") expect(reads).toBe(6);
        if (kind === "malformed") expect(reads).toBe(4);
      } finally {
        read.mockRestore();
      }
    },
    5000,
  );

test("a listener refuses a private file that is no longer the current settings", () => {
  const dir = deviceDir();
  writeMeshNodeConfig(dir, { ...config, peers: [] });
  const previous = join(dir, "previous.json");
  durableIo.writePrivateTextAtomic(previous, JSON.stringify(config));
  const open = durableIo.readPrivateText;
  const read = spyOn(durableIo, "readPrivateText").mockImplementation(
    (directory, _path, ...args) => open(directory, previous, ...args),
  );
  try {
    expect(() => readLiveMeshNodeConfig(dir)).toThrow("INPUT_INVALID");
  } finally {
    read.mockRestore();
  }
}, 5000);

test("a listener waits out a save that has unlinked the opened settings", () => {
  const dir = deviceDir();
  writeMeshNodeConfig(dir, config);
  const realFstat = fs.fstatSync;
  let unlinked = true;
  const fstat = spyOn(fs, "fstatSync").mockImplementation(((
    fd: number,
    options?: fs.StatOptions,
  ) => {
    const stat = realFstat(fd, options);
    if (unlinked) Object.assign(stat, { nlink: 0n });
    return stat;
  }) as typeof realFstat);
  const waits: (number | undefined)[] = [];
  const wait = spyOn(Atomics, "wait").mockImplementation(
    (_view, _index, _value, timeout) => {
      waits.push(timeout);
      unlinked = false;
      writeMeshNodeConfig(dir, { ...config, peers: [] });
      return "timed-out";
    },
  );
  try {
    expect(readLiveMeshNodeConfig(dir)).toEqual(
      validateMeshNodeConfig({ ...config, peers: [] }),
    );
    expect(waits).toEqual([5]);
  } finally {
    wait.mockRestore();
    fstat.mockRestore();
  }
}, 5000);

test("a listener refuses detached settings when a save outlasts all three waits", () => {
  const dir = deviceDir();
  writeMeshNodeConfig(dir, config);
  const realFstat = fs.fstatSync;
  const fstat = spyOn(fs, "fstatSync").mockImplementation(((
    fd: number,
    options?: fs.StatOptions,
  ) => {
    const stat = realFstat(fd, options);
    Object.assign(stat, { nlink: 0n });
    return stat;
  }) as typeof realFstat);
  const waits: (number | undefined)[] = [];
  const wait = spyOn(Atomics, "wait").mockImplementation(
    (_view, _index, _value, timeout) => {
      waits.push(timeout);
      return "timed-out";
    },
  );
  try {
    expect(() => readLiveMeshNodeConfig(dir)).toThrow("UNAVAILABLE");
    expect(waits).toEqual([5, 5, 5]);
  } finally {
    wait.mockRestore();
    fstat.mockRestore();
  }
}, 5000);

test("a malformed or hard-linked settings file is refused without any wait", () => {
  const dir = deviceDir();
  writeMeshNodeConfig(dir, config);
  const path = join(dir, "mesh-node.json");
  const wait = spyOn(Atomics, "wait");
  try {
    durableIo.writePrivateTextAtomic(path, "{");
    expect(() => readLiveMeshNodeConfig(dir)).toThrow("INPUT_INVALID");
    if (process.platform !== "win32") {
      writeMeshNodeConfig(dir, config);
      linkSync(path, join(dir, "second-name.json"));
      expect(() => readLiveMeshNodeConfig(dir)).toThrow("INPUT_INVALID");
    }
    expect(wait).not.toHaveBeenCalled();
  } finally {
    wait.mockRestore();
  }
}, 5000);

for (const kind of ["at open", "with a reused file number"])
  test.skipIf(process.platform === "win32")(
    "a listener refuses settings when every read races saves " + kind,
    () => {
      const dir = deviceDir();
      writeMeshNodeConfig(dir, config);
      const reused = kind === "with a reused file number";
      const lstat = fs.lstatSync;
      const fstat = fs.fstatSync;
      const numbered = <T extends fs.Stats | fs.BigIntStats | undefined>(
        stat: T,
      ): T =>
        reused && stat?.isFile()
          ? Object.assign(stat, { ino: 7n, birthtimeNs: 1n })
          : stat;
      const named = spyOn(fs, "lstatSync").mockImplementation(((
        ...args: Parameters<typeof lstat>
      ) => numbered(lstat(...args))) as typeof lstat);
      const opened = spyOn(fs, "fstatSync").mockImplementation(((
        ...args: Parameters<typeof fstat>
      ) => {
        const stat = numbered(fstat(...args));
        if (reading) {
          reading = false;
          writeMeshNodeConfig(dir, config);
        }
        return stat;
      }) as typeof fstat);
      let reading = false;
      const open = durableIo.readPrivateText;
      const read = spyOn(durableIo, "readPrivateText").mockImplementation(
        (...args) => {
          if (!reused) writeMeshNodeConfig(dir, config);
          reading = true;
          return open(...args);
        },
      );
      try {
        expect(() => readLiveMeshNodeConfig(dir)).toThrow("UNAVAILABLE");
      } finally {
        read.mockRestore();
        opened.mockRestore();
        named.mockRestore();
      }
    },
    5000,
  );

test("a listener refuses settings edited in place during every read", () => {
  const dir = deviceDir();
  writeMeshNodeConfig(dir, config);
  const path = join(dir, "mesh-node.json");
  const size = fs.statSync(path).size;
  const fstat = fs.fstatSync;
  let edits = 0;
  const opened = spyOn(fs, "fstatSync").mockImplementation(((
    ...args: Parameters<typeof fstat>
  ) => {
    const stat = fstat(...args);
    writeFileSync(path, JSON.stringify(config).padEnd(size + ++edits));
    return stat;
  }) as typeof fstat);
  const wait = spyOn(Atomics, "wait");
  try {
    expect(() => readLiveMeshNodeConfig(dir)).toThrow("INPUT_INVALID");
    expect(wait).not.toHaveBeenCalled();
  } finally {
    wait.mockRestore();
    opened.mockRestore();
  }
}, 5000);

for (const kind of ["shared mode", "hard link", "link", "other owner"])
  test.skipIf(process.platform === "win32")(
    "a listener refuses settings swapped during every read for a file with " +
      kind,
    () => {
      const dir = deviceDir();
      writeMeshNodeConfig(dir, config);
      const path = join(dir, "mesh-node.json");
      const open = durableIo.readPrivateText;
      const lstat = fs.lstatSync;
      let swapped = false;
      const owner = spyOn(fs, "lstatSync").mockImplementation(((
        ...args: Parameters<typeof lstat>
      ) => {
        const stat = lstat(...args);
        if (swapped && kind === "other owner" && args[0] === path)
          Object.assign(stat!, { uid: BigInt(process.geteuid!()) + 1n });
        return stat;
      }) as typeof lstat);
      const read = spyOn(durableIo, "readPrivateText").mockImplementation(
        (...args) => {
          swapped = false;
          rmSync(path, { force: true });
          rmSync(join(dir, "alias"), { force: true });
          writeMeshNodeConfig(dir, config);
          const text = open(...args);
          writeMeshNodeConfig(dir, config);
          if (kind === "shared mode") chmodSync(path, 0o644);
          if (kind === "hard link") linkSync(path, join(dir, "alias"));
          if (kind === "link") {
            unlinkSync(path);
            symlinkSync(join(dir, "alias"), path);
          }
          swapped = true;
          return text;
        },
      );
      const wait = spyOn(Atomics, "wait");
      try {
        expect(() => readLiveMeshNodeConfig(dir)).toThrow("INPUT_INVALID");
        expect(wait).not.toHaveBeenCalled();
      } finally {
        wait.mockRestore();
        read.mockRestore();
        owner.mockRestore();
      }
    },
    5000,
  );

for (const kind of ["own", "foreign", "foreign then own"])
  test.skipIf(process.platform === "win32" && kind === "foreign then own")(
    "Windows checks the owner of the settings it opened: " + kind,
    () => {
      const dir = deviceDir();
      writeMeshNodeConfig(dir, config);
      const path = join(dir, "mesh-node.json");
      const foreign = new Set<bigint>();
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      const save = () =>
        durableIo.writePrivateTextAtomic(path, JSON.stringify(config));
      const sid = "S-1-5-21-1";
      const native = spyOn(windowsAcl, "windowsPrivateFiles").mockReturnValue({
        sid,
        owner: (target: string) =>
          foreign.has(fs.lstatSync(target, { bigint: true }).ino)
            ? "S-1-5-21-2"
            : sid,
        read: (target: string) =>
          target === path ? `D:P(A;;FA;;;${sid})` : `D:P(A;OICI;FA;;;${sid})`,
        protect: () => undefined,
      });
      const fstat = fs.fstatSync;
      const held: number[] = [];
      const opened = spyOn(fs, "fstatSync").mockImplementation(((
        ...args: Parameters<typeof fstat>
      ) => {
        const stat = fstat(...args);
        if (kind === "foreign then own" && foreign.has(BigInt(stat.ino)))
          save();
        return stat;
      }) as typeof fstat);
      const open = durableIo.readPrivateText;
      let opens = 0;
      const read = spyOn(durableIo, "readPrivateText").mockImplementation(
        (...args) => {
          opens++;
          if (platform.value !== "win32") held.push(fs.openSync(path, "r"));
          save();
          if (kind !== "own")
            foreign.add(fs.lstatSync(path, { bigint: true }).ino);
          return open(...args);
        },
      );
      Object.defineProperty(process, "platform", {
        ...platform,
        value: "win32",
      });
      try {
        if (kind === "own")
          expect(readLiveMeshNodeConfig(dir).peers).toHaveLength(1);
        else expect(() => readLiveMeshNodeConfig(dir)).toThrow("INPUT_INVALID");
        expect(opens).toBeGreaterThan(0);
      } finally {
        Object.defineProperty(process, "platform", platform);
        read.mockRestore();
        opened.mockRestore();
        native.mockRestore();
        for (const fd of held) fs.closeSync(fd);
      }
    },
    5000,
  );

for (const stage of ["inspection", "open"])
  test.skipIf(process.platform !== "win32")(
    "a listener retries a temporary absence during " + stage,
    () => {
      const dir = deviceDir();
      writeMeshNodeConfig(dir, config);
      const missing =
        stage === "inspection"
          ? spyOn(durableIo, "inspect").mockReturnValueOnce(undefined)
          : spyOn(durableIo, "readPrivateText").mockImplementationOnce(() => {
              throw Object.assign(new Error("missing"), { code: "ENOENT" });
            });
      try {
        expect(readLiveMeshNodeConfig(dir)).toEqual(
          validateMeshNodeConfig(config),
        );
      } finally {
        missing.mockRestore();
      }
    },
    5000,
  );

test("a listener uses defaults after settings are deleted", () => {
  const dir = deviceDir();
  writeMeshNodeConfig(dir, config);
  unlinkSync(join(dir, "mesh-node.json"));
  expect(readLiveMeshNodeConfig(dir)).toEqual(defaultMeshNodeConfig());
}, 5000);

test("a removed device is gone from the first read after its save finishes", () => {
  const dir = deviceDir();
  for (let save = 0; save < 20; save++) {
    writeMeshNodeConfig(dir, config);
    expect(readLiveMeshNodeConfig(dir).peers).toHaveLength(1);
    writeMeshNodeConfig(dir, { ...config, peers: [] });
    expect(readLiveMeshNodeConfig(dir).peers).toHaveLength(0);
  }
}, 5000);

test("a running listener keeps its settings while they are being replaced", async () => {
  const dir = deviceDir();
  writeMeshNodeConfig(dir, config);
  const expected = readMeshNodeConfig(dir);
  const worker = new Worker(
    new URL("./mesh-config-writer.fixture.ts", import.meta.url),
    { workerData: { root: dir, count: 200 } },
  );
  let done = false;
  const finished = new Promise<void>((resolve, reject) => {
    worker.once("message", () => {
      done = true;
      resolve();
    });
    worker.once("error", reject);
  });
  try {
    while (!done) {
      for (let read = 0; read < 20; read++)
        expect(readLiveMeshNodeConfig(dir)).toEqual(expected);
      await Promise.race([finished, Bun.sleep(1)]);
    }
  } finally {
    await worker.terminate();
  }
}, 30000);
test("only Windows repeats a save refused because the settings are open elsewhere", () => {
  const dir = deviceDir();
  const refused = Object.assign(new Error("open elsewhere"), { code: "EPERM" });
  const save = spyOn(durableIo, "writePrivateTextAtomic");
  try {
    save.mockImplementationOnce(() => {
      throw refused;
    });
    const write = () => writeMeshNodeConfig(dir, config);
    if (process.platform === "win32") {
      write();
      expect(readMeshNodeConfig(dir).peers).toHaveLength(1);
      expect(save).toHaveBeenCalledTimes(2);
    } else expect(write).toThrow();
    save.mockClear();
    save.mockImplementation(() => {
      throw refused;
    });
    expect(write).toThrow();
    expect(save).toHaveBeenCalledTimes(process.platform === "win32" ? 21 : 1);
  } finally {
    save.mockRestore();
  }
}, 5000);
test("one refused read is repeated and lasting damage is still refused", () => {
  const dir = deviceDir();
  writeMeshNodeConfig(dir, config);
  const read = spyOn(durableIo, "readPrivateText").mockImplementationOnce(
    () => {
      throw new Error("replaced");
    },
  );
  try {
    expect(readLiveMeshNodeConfig(dir).peers).toHaveLength(1);
  } finally {
    read.mockRestore();
  }
  writeFileSync(join(dir, "mesh-node.json"), "{");
  expect(() => readLiveMeshNodeConfig(dir)).toThrow();
}, 5000);
test.skipIf(process.platform !== "win32")(
  "a listener reads the published settings while inspection misses during rename",
  () => {
    const dir = deviceDir();
    writeMeshNodeConfig(dir, config);
    const path = join(dir, "mesh-node.json");
    const rename = fs.renameSync;
    const inspect = durableIo.inspect;
    let observed: unknown;
    const save = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      const missing = spyOn(durableIo, "inspect").mockImplementation((name) =>
        name === path ? undefined : inspect(name),
      );
      try {
        observed = readLiveMeshNodeConfig(dir);
      } finally {
        missing.mockRestore();
      }
      rename(from, to);
    });
    try {
      writeMeshNodeConfig(dir, { ...config, peers: [] });
      expect(observed).toEqual(validateMeshNodeConfig(config));
    } finally {
      save.mockRestore();
    }
    expect(readLiveMeshNodeConfig(dir).peers).toHaveLength(0);
    unlinkSync(path);
    expect(readLiveMeshNodeConfig(dir)).toEqual(defaultMeshNodeConfig());
  },
  5000,
);
test.skipIf(process.platform !== "win32")(
  "a device removed during the last read of a listener is gone",
  () => {
    const dir = deviceDir();
    writeMeshNodeConfig(dir, config);
    const path = join(dir, "mesh-node.json");
    const inspect = durableIo.inspect;
    const open = durableIo.readPrivateText;
    let hidden = true;
    let reads = 0;
    const missing = spyOn(durableIo, "inspect").mockImplementation((name) =>
      hidden && name === path ? undefined : inspect(name),
    );
    const read = spyOn(durableIo, "readPrivateText").mockImplementation(
      (...args) => {
        const text = open(...args);
        if (++reads <= 2) throw new Error("read interrupted");
        if (reads === 3) {
          hidden = false;
          writeMeshNodeConfig(dir, { ...config, peers: [] });
          hidden = true;
        }
        return text;
      },
    );
    try {
      expect(readLiveMeshNodeConfig(dir).peers).toHaveLength(0);
      expect(reads).toBe(4);
    } finally {
      read.mockRestore();
      missing.mockRestore();
    }
  },
  5000,
);

test("two saves on the last retry cannot preserve a removed device", () => {
  const dir = deviceDir();
  writeMeshNodeConfig(dir, config);
  const open = durableIo.readPrivateText;
  let reads = 0;
  const read = spyOn(durableIo, "readPrivateText").mockImplementation(
    (...args) => {
      const text = open(...args);
      reads++;
      if (reads <= 2) throw new Error("read interrupted");
      if (reads === 3) writeMeshNodeConfig(dir, config);
      if (reads === 4) writeMeshNodeConfig(dir, { ...config, peers: [] });
      return text;
    },
  );
  try {
    expect(() => readLiveMeshNodeConfig(dir)).toThrow("UNAVAILABLE");
    expect(reads).toBe(4);
    expect(
      resolvePinnedPeer(readLiveMeshNodeConfig(dir), "other"),
    ).toBeUndefined();
  } finally {
    read.mockRestore();
  }
}, 5000);
