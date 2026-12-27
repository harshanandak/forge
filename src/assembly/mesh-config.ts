import { join } from "node:path";
import { ensurePrivateDirectory } from "../adapters/store-sqlite/file-ops.ts";
import {
  errorCode,
  inspect as pathInfo,
  PrivateFileReplaced,
  readPrivateText,
  sameFile,
  writePrivateTextAtomic,
} from "../adapters/fs/durable-io.ts";
import { windowsPrivateFiles } from "../adapters/process/windows-acl.ts";
import { privateFileGuard } from "../adapters/store-sqlite/private-files.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { parseJsonWithUniqueNames } from "../contract/json-unique-names.ts";
import {
  defaultMeshNodeConfig,
  type MeshNodeConfig,
  invalidMeshConfig,
  validateMeshNodeConfig,
} from "../contract/mesh-config.ts";

type BigIntStats = NonNullable<ReturnType<typeof pathInfo>>;
const limit = 65536;
const file = "mesh-node.json";
const windowsGuard = (verifyOnly: boolean) =>
  privateFileGuard(windowsPrivateFiles(), {
    requireOwner: "device",
    verifyOnly,
  });
function inspect(path: string) {
  const entry = pathInfo(path);
  if (entry && (!entry.isFile() || entry.size > BigInt(limit)))
    invalidMeshConfig();
  return entry;
}
function checkDeviceDirectory(deviceRoot: string, created = false): void {
  const entry = pathInfo(deviceRoot);
  if (!entry || entry.isSymbolicLink() || !entry.isDirectory())
    invalidMeshConfig();
  if (process.platform === "win32") {
    windowsGuard(!created).directory(deviceRoot, created);
    return;
  }
  const uid = process.geteuid?.();
  if (
    uid === undefined ||
    entry.uid !== BigInt(uid) ||
    (entry.mode & 0o7777n) !== 0o700n
  )
    invalidMeshConfig();
}
export function hasMeshNodeConfig(deviceRoot: string): boolean {
  try {
    return !!inspect(join(deviceRoot, file));
  } catch {
    return invalidMeshConfig();
  }
}
function readSnapshot(
  deviceRoot: string,
  path: string,
  held: BigIntStats,
  live: boolean,
): MeshNodeConfig {
  const guard = process.platform === "win32" ? windowsGuard(true) : undefined;
  guard?.directory(deviceRoot);
  guard?.file(path);
  let identity: BigIntStats | undefined;
  const verifyCurrent = (opened: BigIntStats) => {
    const current = inspect(path);
    if (
      !current ||
      !sameFile(current, opened) ||
      current.ctimeNs !== opened.ctimeNs ||
      current.size !== opened.size ||
      current.nlink !== 1n
    )
      invalidMeshConfig();
  };
  const verifyOpened = (opened: BigIntStats) => {
    if (opened.ino === 0n) invalidMeshConfig();
    identity = opened;
    if (sameFile(held, opened)) return;
    checkDeviceDirectory(deviceRoot);
    verifyCurrent(opened);
    if (guard) {
      guard.file(path);
      verifyCurrent(opened);
    }
  };
  const text = readPrivateText(
    deviceRoot,
    path,
    limit,
    live ? undefined : held,
    live ? verifyOpened : undefined,
    true,
  );
  const config = validateMeshNodeConfig(parseJsonWithUniqueNames(text));
  if (live) {
    if (!identity) invalidMeshConfig();
    verifyCurrent(identity);
  }
  return config;
}
function readConfig(deviceRoot: string, live: boolean): MeshNodeConfig {
  const path = join(deviceRoot, file);
  try {
    const held = inspect(path);
    if (!held) return defaultMeshNodeConfig();
    try {
      return readSnapshot(deviceRoot, path, held, live);
    } catch (error) {
      if (!live) throw error;
      if (error instanceof PrivateFileReplaced) pause(5);
      const replacement = inspect(path);
      if (!replacement || sameFile(held, replacement)) throw error;
      return readSnapshot(deviceRoot, path, replacement, live);
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") return defaultMeshNodeConfig();
    return invalidMeshConfig();
  }
}
export function readMeshNodeConfig(deviceRoot: string): MeshNodeConfig {
  return readConfig(deviceRoot, false);
}
export function readLiveMeshNodeConfig(deviceRoot: string): MeshNodeConfig {
  for (let retries = 2; ; retries--)
    try {
      return readConfig(deviceRoot, true);
    } catch (error) {
      if (retries === 0) throw error;
    }
}
const openElsewhere = new Set(["EPERM", "EACCES", "EBUSY"]);
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function replaceOpenFile(path: string, text: string): void {
  for (let retries = 20; ; retries--)
    try {
      writePrivateTextAtomic(path, text);
      return;
    } catch (error) {
      if (
        process.platform !== "win32" ||
        retries === 0 ||
        !openElsewhere.has(errorCode(error) ?? "")
      )
        throw error;
      pause(10);
    }
}
export function writeMeshNodeConfig(deviceRoot: string, raw: unknown): void {
  const text = JSON.stringify(validateMeshNodeConfig(raw));
  if (Buffer.byteLength(text) > limit) invalidMeshConfig();
  try {
    const existing = pathInfo(deviceRoot);
    if (existing) checkDeviceDirectory(deviceRoot);
    else {
      ensurePrivateDirectory(deviceRoot);
      checkDeviceDirectory(deviceRoot, true);
    }
    const path = join(deviceRoot, file);
    inspect(path);
    replaceOpenFile(path, text);
    if (process.platform === "win32") windowsGuard(true).file(path);
  } catch (error) {
    if (error instanceof ForgeFailure) throw error;
    invalidMeshConfig();
  }
}
