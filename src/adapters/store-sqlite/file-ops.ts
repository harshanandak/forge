import { acquireFile, releaseFile } from "./descriptors.ts";
import {
  lstatSync,
  type BigIntStats,
  chmodSync,
  constants,
  closeSync,
  fsyncSync,
  fstatSync,
  linkSync,
  lstatSync as inspectAuthorityPath,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import type { PrivateFileGuard } from "./private-files.ts";

export const deviceDirectoryFs: {
  stat(
    path: string,
  ):
    | Pick<BigIntStats, "dev" | "ino" | "isDirectory" | "isSymbolicLink">
    | undefined;
  mkdir(path: string, options: { mode: number }): unknown;
} = {
  stat: (path) => lstatSync(path, { bigint: true, throwIfNoEntry: false }),
  mkdir: mkdirSync,
};

export interface DirectorySyncPort {
  readonly security?: PrivateFileGuard;
  readonly platform: string;
  openSync(path: string, flags: "r"): number;
  fsyncSync(fd: number): void;
  closeSync(fd: number): void;
  renameSync?(from: string, to: string): void;
}

export interface DirectoryCreatePort extends DirectorySyncPort {
  statSync(path: string): { isDirectory(): boolean };
  mkdirSync(path: string, options: { mode: number }): void;
}

const nodeFs: DirectoryCreatePort = {
  platform: process.platform,
  openSync,
  fsyncSync,
  closeSync,
  renameSync,
  statSync,
  mkdirSync,
};

export function securedFileOps(
  security: PrivateFileGuard,
  fs: DirectorySyncPort = nodeFs,
): DirectorySyncPort & { renameSync(from: string, to: string): void } {
  return {
    ...fs,
    security,
    renameSync: (from, to) =>
      fs.renameSync ? fs.renameSync(from, to) : renameSync(from, to),
  };
}

export function syncParentDirectory(
  path: string,
  fs: DirectorySyncPort = nodeFs,
): void {
  if (fs.platform === "win32") return;
  const fd = fs.openSync(dirname(path), "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Sync every path entry on each attempt, including entries left by a failed sync. */
export function ensurePrivateDirectory(
  path: string,
  fs: DirectoryCreatePort = nodeFs,
): void {
  const directories: string[] = [];
  let current = resolve(path);
  while (dirname(current) !== current) {
    directories.push(current);
    current = dirname(current);
  }
  for (const directory of directories.reverse()) {
    try {
      if (!fs.statSync(directory).isDirectory())
        throw new Error(`State directory is not a directory: ${directory}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      try {
        fs.mkdirSync(directory, { mode: 0o700 });
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== "EEXIST" ||
          !fs.statSync(directory).isDirectory()
        )
          throw error;
      }
    }
    syncParentDirectory(directory, fs);
  }
}

export function reservePrivateFile(path: string): void {
  releaseFile(createPrivateFile(path, "wx"));
}

export function createPrivateFile(
  path: string,
  flags: "wx" | "wx+",
  fs?: DirectorySyncPort,
): number {
  fs?.security?.directory(dirname(path));
  const fd = openSync(path, flags, 0o600);
  try {
    fs?.security?.file(path);
    syncParentDirectory(path, fs);
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  return fd;
}

export function isEmptyFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory() && readdirSync(path).length === 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

export function writePrivateFolder(
  path: string,
  files: Readonly<Record<string, Uint8Array>>,
  security?: PrivateFileGuard,
): void {
  const ops = security ? { ...nodeFs, security } : nodeFs;
  ensurePrivateDirectory(path, ops);
  const created: string[] = [];
  try {
    for (const [name, data] of Object.entries(files)) {
      const file = join(path, name);
      const fd = createPrivateFile(file, "wx", ops);
      created.push(file);
      try {
        writeFileSync(fd, data);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
  } catch (error) {
    for (const file of created) removeDurable(file, { force: true }, ops);
    throw error;
  }
}
export function openStoreFile(
  path: string,
  readOnly: boolean,
  fs?: DirectorySyncPort,
  noFollow = false,
  create = true,
): number {
  const flags =
    noFollow && constants.O_NOFOLLOW
      ? (readOnly ? constants.O_RDONLY : constants.O_RDWR) |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK
      : readOnly
        ? "r"
        : "r+";
  if (readOnly) {
    fs?.security?.file(path);
    return acquireFile(path, flags);
  }
  fs?.security?.directory(dirname(path));
  try {
    fs?.security?.file(path);
    return acquireFile(path, flags);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !create)
      throw error;
  }
  try {
    return createPrivateFile(path, "wx", fs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return acquireFile(path, flags);
  }
}

export function writePrivateFile(
  path: string,
  data: Uint8Array,
  fs?: DirectorySyncPort,
): void {
  const fd = createPrivateFile(path, "wx", fs);
  try {
    writeFileSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

export function readRawStore(path: string, copy?: string): string {
  if (copy !== undefined) {
    copyPrivateFile(path, copy);
    return "";
  }
  const fd = openStoreFile(path, true, undefined, true, false);
  try {
    const { dev, ino } = fstatSync(fd, { bigint: true });
    const counter = Buffer.alloc(4);
    const count = readSync(fd, counter, 0, counter.length, 24);
    return `${dev}:${ino}:${counter.toString("hex", 0, count)}`;
  } finally {
    releaseFile(fd);
  }
}

/** SQLite must create VACUUM output itself; its containing directory is private until this adopts it. */
export function adoptPrivateFile(path: string, fs?: DirectorySyncPort): void {
  fs?.security?.file(path);
  if (process.platform !== "win32") chmodSync(path, 0o600);
  syncParentDirectory(path, fs);
}

export function copyPrivateFile(
  from: string,
  to: string,
  fs?: DirectorySyncPort,
): void {
  const source = acquireFile(from, "r");
  try {
    const target = createPrivateFile(to, "wx", fs);
    try {
      const buffer = Buffer.alloc(65536);
      let offset = 0;
      let count: number;
      while ((count = readSync(source, buffer, 0, buffer.length, offset)) > 0) {
        offset += count;
        let written = 0;
        while (written < count) {
          const progress = writeSync(target, buffer, written, count - written);
          if (progress <= 0) throw new Error("Store copy made no progress");
          written += progress;
        }
      }
    } finally {
      closeSync(target);
    }
  } finally {
    releaseFile(source);
  }
}

export function renameDurable(
  from: string,
  to: string,
  fs: DirectorySyncPort = nodeFs,
): void {
  (fs.renameSync ?? renameSync)(from, to);
  syncParentDirectory(to, fs);
  if (dirname(from) !== dirname(to)) syncParentDirectory(from, fs);
}

/** Publish a completed file without replacing a competing creator's destination. */
export function linkDurable(
  from: string,
  to: string,
  fs?: DirectorySyncPort,
): void {
  linkSync(from, to);
  syncParentDirectory(to, fs);
}

export function removeDurable(
  path: string,
  options?: { recursive?: boolean; force?: boolean },
  fs?: DirectorySyncPort,
  primary?: unknown,
): void {
  try {
    rmSync(path, options);
    syncParentDirectory(path, fs);
  } catch (error) {
    if (!(primary instanceof Error)) throw error;
    Object.defineProperty(primary, "cause", {
      value: error,
      configurable: true,
    });
  }
}

export function removeEmptyDirectory(
  path: string,
  fs: DirectorySyncPort = nodeFs,
): void {
  rmdirSync(path);
  syncParentDirectory(path, fs);
}

export function readFileBytes(path: string): Buffer {
  return readFileSync(path);
}

export function canonicalPath(path: string): string {
  return realpathSync.native(resolve(path));
}

export function directoryEntries(path: string): string[] {
  return readdirSync(path);
}

export function pathIsDirectory(path: string): boolean {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  return entry?.isDirectory() ?? false;
}

export function pathExists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

export function makePrivateTempDirectory(
  prefix: string,
  fs?: DirectorySyncPort,
): string {
  const path = `${prefix}${randomUUID()}`;
  mkdirSync(path, { mode: 0o700 });
  try {
    fs?.security?.directory(path, true);
    syncParentDirectory(path, fs);
    return path;
  } catch (error) {
    removeDurable(path, { recursive: true, force: true }, fs, error);
    throw error;
  }
}

export interface AuthorityPin {
  matches(identity: string): boolean;
  close(): void;
}

interface AuthorityFile {
  path: string;
  key: string;
  probePath: string;
  identity(): string | undefined;
  create(): void;
  pin(): AuthorityPin;
}

function fileIdentity(file: { dev: bigint; ino: bigint }): string {
  return `${file.dev}:${file.ino}`;
}

export function authorityFile(
  root: string,
  name: ".forge/authority.lock" | "trust.sqlite.lock",
): AuthorityFile {
  const sharedRoot = realpathSync.native(root);
  const directory = dirname(join(sharedRoot, name));
  const locate = () => {
    let parent: string;
    try {
      parent = realpathSync.native(directory);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "ENOENT" ||
        inspectAuthorityPath(directory, { throwIfNoEntry: false })
      )
        throw error;
      parent = directory;
    }
    const offset = relative(sharedRoot, parent);
    if (isAbsolute(offset) || offset === ".." || offset.startsWith(".." + sep))
      throw new Error("Authority directory leaves the shared checkout");
    return join(parent, basename(name));
  };
  const path = locate();
  const identity = () => {
    const file = inspectAuthorityPath(path, {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (!file) return;
    if (!file.isFile() || file.nlink !== 1n || file.size !== 0n)
      throw new Error("Invalid authority lock file");
    return fileIdentity(file);
  };
  return {
    path,
    key: join(sharedRoot, name),
    probePath: inspectAuthorityPath(dirname(path), { throwIfNoEntry: false })
      ? dirname(path)
      : sharedRoot,
    identity,
    create() {
      if (locate() !== path)
        throw new Error("Authority directory changed before lock creation");
      releaseFile(createPrivateFile(path, "wx"));
    },
    pin() {
      const fd = openStoreFile(path, true, undefined, true, false);
      return {
        matches(expected) {
          try {
            return (
              locate() === path &&
              identity() === expected &&
              fileIdentity(fstatSync(fd, { bigint: true })) === expected
            );
          } catch {
            return false;
          }
        },
        close: () => releaseFile(fd),
      };
    },
  };
}
