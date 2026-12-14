import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { createPrivateFile } from "../adapters/fs/durable-io.ts";
import { buildIdentity } from "../version.ts";

export function daemonBuild(): string {
  const { version, commit, dirty } = buildIdentity;
  const modified = statSync(fileURLToPath(import.meta.url)).mtimeMs;
  return `${version}\0${commit ?? ""}\0${String(dirty)}\0${String(modified)}`;
}

export function publishDaemonKey(path: string, key: Buffer): void {
  rmSync(path, { force: true });
  const fd = createPrivateFile(path, false);
  try {
    writeSync(fd, key);
  } finally {
    closeSync(fd);
  }
}

export function removeDaemonKey(path: string): boolean {
  try {
    rmSync(path, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function removeStaleSocket(address: string): void {
  unlinkSync(address);
}

function privatePosixKey(deviceRoot: string, keyPath: string): Buffer {
  const uid = process.geteuid?.();
  const root = lstatSync(deviceRoot);
  if (
    uid === undefined ||
    !root.isDirectory() ||
    root.uid !== uid ||
    (root.mode & 0o7777) !== 0o700
  )
    throw new Error("untrusted daemon key");
  const fd = openSync(keyPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const file = fstatSync(fd);
    if (
      !file.isFile() ||
      file.nlink !== 1 ||
      file.uid !== uid ||
      (file.mode & 0o7777) !== 0o600
    )
      throw new Error("untrusted daemon key");
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

async function privateWindowsKey(
  deviceRoot: string,
  keyPath: string,
): Promise<Buffer> {
  const key = readFileSync(keyPath);
  const [{ windowsPrivateFiles }, { privateFileGuard }] = await Promise.all([
    import("../adapters/process/windows-acl.ts"),
    import("../adapters/store-sqlite/private-files.ts"),
  ]);
  const guard = privateFileGuard(windowsPrivateFiles(), {
    requireOwner: "device",
    verifyOnly: true,
  });
  guard.directory(deviceRoot);
  guard.file(keyPath);
  return key;
}

export async function readDaemonKey(
  deviceRoot: string,
  keyPath: string,
): Promise<Buffer | "absent" | "untrusted"> {
  try {
    return process.platform === "win32"
      ? await privateWindowsKey(deviceRoot, keyPath)
      : privatePosixKey(deviceRoot, keyPath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? "absent"
      : "untrusted";
  }
}
