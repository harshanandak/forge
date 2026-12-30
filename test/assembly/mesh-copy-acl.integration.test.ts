import { expect, test, afterEach } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { meshFiles } from "../../src/assembly/mesh-file-access.ts";
import { writeMeshNodeConfig } from "../../src/assembly/mesh-config.ts";
import { execFileSync } from "node:child_process";
import { windowsPrivateFiles } from "../../src/adapters/process/windows-acl.ts";
import { privateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";
import { writeVerified } from "../../src/adapters/fs/durable-io.ts";

const windows = test.skipIf(process.platform !== "win32");
const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "mesh-access-")));
afterEach(() => rmSync(folder, { recursive: true, force: true }));
const data = Buffer.from("hello");
const hash = createHash("sha256").update(data).digest("hex");
function setup() {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const root = join(folder, "owner");
  const { publicKey } = generateKeyPairSync("ed25519");
  const peer = { nodeId: "peer", role: "worker" as const, publicKey };
  const config = {
    v: 1,
    enabled: true,
    files: true,
    nodeId: "owner",
    role: "hub",
    peers: [
      {
        nodeId: "peer",
        role: "worker",
        publicKeyPem: publicKey
          .export({ type: "spki", format: "pem" })
          .toString(),
      },
    ],
  };
  writeMeshNodeConfig(root, config);
  const dir = join(folder, "work");
  mkdirSync(dir, { mode: 0o700 });
  const path = join(dir, "data");
  const open = (copy = false) =>
    meshFiles(root, copy)(peer, new AbortController().signal);
  return { root, dir, path, config, open, peer };
}
function sharedTarget() {
  const target = setup();
  execFileSync("icacls", [target.dir, "/grant", "*S-1-5-32-545:(OI)(CI)M"]);
  return target;
}

windows(
  "arriving and published bytes have only the owner's access entry",
  async () => {
    const { dir, path, open } = sharedTarget();
    const acl = windowsPrivateFiles();
    const verify = privateFileGuard(acl, {
      requireOwner: true,
      verifyOnly: true,
    });
    function* pieces() {
      yield data.subarray(0, 2);
      const stage = join(dir, readdirSync(dir)[0]!);
      verify.directory(stage);
      verify.file(join(stage, readdirSync(stage)[0]!));
      yield data.subarray(2);
    }
    await open(true).create(path, pieces(), 5, hash);
    verify.file(path);
    expect(readFileSync(path)).toEqual(data);
    expect(readdirSync(dir)).toEqual(["data"]);
  },
  15000,
);

windows(
  "a failed file ACL check removes the empty file and stage",
  async () => {
    const { dir, path } = sharedTarget();
    const guard = privateFileGuard(windowsPrivateFiles(), {
      requireOwner: true,
    });
    await expect(
      writeVerified(path, [data], 5, hash, () => {}, {
        ...guard,
        file() {
          throw new Error("ACL unavailable");
        },
      }),
    ).rejects.toThrow("ACL unavailable");
    expect(readdirSync(dir)).toEqual([]);
  },
  15000,
);

windows(
  "an interrupted copy removes its private staging folder",
  async () => {
    const { dir, path, open } = sharedTarget();
    function* interrupted() {
      yield data.subarray(0, 2);
      throw new Error("interrupted");
    }
    await expect(
      open(true).create(path, interrupted(), 5, hash),
    ).rejects.toThrow();
    expect(readdirSync(dir)).toEqual([]);
  },
  15000,
);
