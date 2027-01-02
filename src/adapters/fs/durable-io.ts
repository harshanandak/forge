import { sameEntry } from "../../contract/file-identity.ts";
import {
  type BigIntStats,
  type Dir,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fsyncSync,
  fstatSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  linkSync,
  openSync,
  opendirSync,
  readFileSync,
  readlinkSync,
  readSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  realpathSync,
  statfsSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { lstat, opendir, readdir, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { types } from "node:util";
import { ForgeFailure } from "../../contract/failure.ts";
import type { PrivateCreation } from "../../ports/private-creation.ts";

export function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : undefined;
}

export function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

/** Windows does not expose directory fsync through Node's file descriptors. */
export function syncParentDirectory(path: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(dirname(path), "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function createPrivateDirectory(
  path: string,
  sync: typeof syncParentDirectory = syncParentDirectory,
): void {
  mkdirSync(path, { mode: 0o700 });
  sync(path);
}

export function createPrivateFile(
  path: string,
  executable: boolean,
  flags: "wx" | "wx+" = "wx",
): number {
  const fd = openSync(path, flags, executable ? 0o700 : 0o600);
  try {
    if (process.platform !== "win32")
      fchmodSync(fd, executable ? 0o700 : 0o600);
    syncParentDirectory(path);
    return fd;
  } catch (error) {
    closeSync(fd);
    try {
      unlinkSync(path);
    } catch {
      /* Preserve the failed durability operation. */
    }
    throw error;
  }
}

export function createPrivateEmptyFile(path: string): void {
  closeSync(createPrivateFile(path, false));
}

export function replaceDurable(from: string, to: string): void {
  renameSync(from, to);
  syncParentDirectory(to);
  if (dirname(from) !== dirname(to)) syncParentDirectory(from);
}

export function publishExclusive(
  from: string,
  to: string,
  onSyncFailure?: () => void,
  sync: typeof syncParentDirectory = syncParentDirectory,
): void {
  linkSync(from, to);
  try {
    sync(to);
  } catch (error) {
    if (!onSyncFailure) throw error;
    onSyncFailure();
  }
}

export function publishExclusiveVisible(from: string, to: string): void {
  publishExclusive(from, to, () => undefined);
}

export function copyPrivateExclusive(
  from: string,
  to: string,
  write?: DurableWriteFn,
): void {
  const bytes = readFileSync(from);
  const fd = createPrivateFile(to, false);
  let closed = false;
  try {
    writeAllSync(fd, bytes, write);
    fsyncSync(fd);
    closed = true;
    closeSync(fd);
  } catch (error) {
    if (!closed) attempt(() => closeSync(fd));
    attempt(() => removeDurable(to));
    throw error;
  }
}

export function removePrivateDirectory(path: string): void {
  rmdirSync(path);
  syncParentDirectory(path);
}

export function removeDurable(path: string): void {
  unlinkSync(path);
  syncParentDirectory(path);
}

/**
 * Writes a private file by atomic replace: a new 0600 file is renamed over the old one, so a
 * broader mode on the old file is never inherited.
 */
export type DurableWriteFn = (
  fd: number,
  buffer: Buffer,
  offset: number,
  length: number,
) => number;

export function writeAllSync(
  fd: number,
  buffer: Buffer,
  write: DurableWriteFn = (target, chunk, offset, length) =>
    writeSync(target, chunk, offset, length),
): void {
  let written = 0;
  while (written < buffer.length) {
    const progress = write(fd, buffer, written, buffer.length - written);
    if (progress <= 0) throw new Error("Private file write made no progress");
    written += progress;
  }
}

export function writePrivateTextIfAbsent(file: string, contents: string): void {
  try {
    writePrivateTextAtomic(file, contents, undefined, "exclusive");
  } catch (error) {
    if (errorCode(error) !== "EEXIST" || !existsSync(file)) throw error;
  }
}

export function writePrivateTextAtomic(
  path: string,
  text: string,
  write: DurableWriteFn = (target, chunk, offset, length) =>
    writeSync(target, chunk, offset, length),
  publication: "replace" | "exclusive" = "replace",
): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const fd = createPrivateFile(temporary, false);
  try {
    try {
      writeAllSync(fd, Buffer.from(text), write);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (publication === "exclusive") {
      publishExclusive(temporary, path);
      removeDurable(temporary);
    } else replaceDurable(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      /* Preserve the failed write. */
    }
    throw error;
  }
}

/**
 * Why a file that grants authority cannot be trusted, or undefined when it is missing or fine.
 * POSIX: it must be a regular file owned by this user and not group- or world-writable. Windows
 * relies on the protected device folder the file is created in.
 */
export function untrustedFileReason(path: string): string | undefined {
  if (process.platform === "win32") return undefined;
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(path);
  } catch {
    return undefined;
  }
  if (!info.isFile()) return "it is not a regular file";
  if (info.uid !== process.getuid?.())
    return "it is not owned by the current user";
  if ((info.mode & 0o022) !== 0) return "it is group- or world-writable";
  return undefined;
}

const linuxFilesystem = {
  ext: 0xef53,
  xfs: 0x58465342,
  btrfs: 0x9123683e,
  tmpfs: 0x01021994,
};
const localPosixAclFilesystems = new Set(Object.values(linuxFilesystem));
export const inspect = (path: string): BigIntStats | undefined =>
  lstatSync(path, { bigint: true, throwIfNoEntry: false });
export const requireEntry = (path: string): BigIntStats =>
  lstatSync(path, { bigint: true });
interface NamespaceIo {
  rename: typeof renameSync;
  unlink: typeof unlinkSync;
  syncParent: typeof syncParentDirectory;
  verifyContents?: () => boolean;
}

const native: NamespaceIo = {
  rename: renameSync,
  unlink: unlinkSync,
  syncParent: syncParentDirectory,
};

interface PrivateParent {
  readonly path: string;
  readonly info: BigIntStats;
}

function conflict(
  message = "Private file namespace operation refused",
  reason = "private-create-conflict",
): ForgeFailure {
  return new ForgeFailure(
    { code: "ACCOUNT_INTEGRITY", message, retry: "never" },
    reason,
  );
}

export function admitPrivateParent(parent: string): PrivateParent {
  const uid = process.geteuid?.();
  if (process.platform !== "linux" || uid === undefined)
    throw new ForgeFailure(
      {
        code: "UNAVAILABLE",
        message: "Exclusive private creation requires Linux",
        retry: "never",
      },
      "private-create-unsupported",
    );
  if (parent.split("/").includes("..")) throw conflict();
  const path = resolve(parent);
  const chain = [path];
  for (let child = path; dirname(child) !== child;) {
    child = dirname(child);
    chain.push(child);
  }
  const owner = BigInt(uid);
  try {
    for (const directory of chain.reverse()) {
      const info = inspect(directory);
      if (
        !info?.isDirectory() ||
        (info.uid !== owner && info.uid !== 0n) ||
        ((info.mode & 0o022n) !== 0n && (info.mode & 0o1000n) === 0n) ||
        !localPosixAclFilesystems.has(statfsSync(directory).type >>> 0)
      )
        throw conflict();
      if (
        directory === path &&
        info.uid === owner &&
        (info.mode & 0o7777n) === 0o700n
      )
        return { path, info };
    }
  } catch {
    throw conflict();
  }
  throw conflict();
}

function recoverCaptured(target: string, captured: string, io: NamespaceIo) {
  const entry = inspect(captured);
  if (!entry) return;
  const directory = entry.isDirectory();
  const reservation = directory ? undefined : openSync(target, "wx", 0);
  if (directory) mkdirSync(target, 0);
  try {
    if (reservation !== undefined) closeSync(reservation);
    io.rename(captured, target);
  } catch (error) {
    const marker = join(dirname(captured), "reservation");
    renameSync(target, marker);
    if (directory) rmdirSync(marker);
    else unlinkSync(marker);
    throw error;
  }
  io.syncParent(captured);
  io.syncParent(target);
}

function removeCaptured(
  target: string,
  captured: string,
  expected: BigIntStats,
  io: NamespaceIo,
) {
  io.rename(target, captured);
  try {
    io.syncParent(captured);
    io.syncParent(target);
    if (
      io.verifyContents?.() === false ||
      !sameEntry(inspect(captured), expected)
    )
      throw conflict();
    io.unlink(captured);
  } catch (error) {
    recoverCaptured(target, captured, io);
    throw error;
  }
}

function verifyRemoved(target: string, failed: boolean): void {
  let replaced: boolean | undefined;
  try {
    replaced = Boolean(inspect(target));
  } catch {
    if (!failed)
      throw conflict(
        "Private file removed; live name could not be verified",
        "private-create-rollback-live-name-unconfirmed",
      );
  }
  if (failed) {
    const message = "Private file removed with unconfirmed durability";
    throw conflict(
      replaced ? `${message}; replacement preserved` : message,
      "private-create-rollback-durability-unconfirmed",
    );
  }
  if (replaced) throw conflict();
}

const quarantineFolder = (parent: string) =>
  join(parent, `.private-${randomUUID()}`);
const LINUX_PATH_MAX_BYTES = 4096;

function verifyPrivateDirectory(folder: string, uid: bigint): void {
  chmodSync(folder, 0o700);
  const info = inspect(folder);
  if (
    !info?.isDirectory() ||
    info.uid !== uid ||
    (info.mode & 0o7777n) !== 0o700n
  )
    throw conflict();
}

export function quarantinePrivateEntry(
  parent: PrivateParent,
  name: string,
  originalFd: number,
  hooks: Partial<NamespaceIo> = {},
): void {
  if (!name || basename(name) !== name || name === "." || name === "..")
    throw conflict();
  const checked = admitPrivateParent(parent.path);
  let expected: BigIntStats;
  try {
    expected = fstatSync(originalFd, { bigint: true });
  } catch {
    throw conflict();
  }
  if (
    !sameEntry(checked.info, parent.info) ||
    !expected.isFile() ||
    expected.uid !== checked.info.uid ||
    expected.ino === 0n
  )
    throw conflict();

  const target = join(checked.path, name);
  const folder = quarantineFolder(checked.path);
  const captured = join(folder, "entry");
  const io = { ...native, ...hooks };

  try {
    if (!inspect(target)) throw conflict();
    mkdirSync(folder, 0o700);
    let removed = false;
    let failure: { error: unknown } | undefined;
    try {
      verifyPrivateDirectory(folder, checked.info.uid);
      removeCaptured(target, captured, expected, io);
      removed = true;
      io.syncParent(captured);
    } catch (error) {
      failure = { error };
    }
    try {
      if (inspect(captured))
        throw conflict(
          `Private file rollback retained an entry at ${basename(folder)}/entry`,
          "private-create-restoration-incomplete",
        );
      rmdirSync(folder);
      io.syncParent(target);
    } catch (error) {
      if (error instanceof ForgeFailure) throw error;
      failure ??= { error };
    }
    if (removed) verifyRemoved(target, Boolean(failure));
    if (failure) throw failure.error;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EEXIST") throw conflict();
    if (code)
      throw Object.assign(new Error("Private file namespace I/O failed"), {
        code,
      });
    throw error;
  }
}

interface WindowsStaging {
  holdPrivateParent(path: string): { path: string; close: () => void };
  secureDirectory(path: string): void;
  verifyFile(path: string): void;
}

const safeFailure = (error: unknown) =>
  error instanceof ForgeFailure ? error : conflict();
const incomplete = (detail: string) =>
  conflict(
    `Private file cleanup incomplete: ${detail}`,
    "private-create-cleanup-incomplete",
  );
function matchesContents(fd: number, size: number, digest: string): boolean {
  if (fstatSync(fd, { bigint: true }).size !== BigInt(size)) return false;
  return digestContents(fd, size) === digest;
}
function digestContents(fd: number, size: number) {
  const hash = createHash("sha256");
  const chunk = Buffer.alloc(Math.min(size, 64 * 1024));
  for (let offset = 0; offset < size;) {
    const count = readSync(
      fd,
      chunk,
      0,
      Math.min(chunk.length, size - offset),
      offset,
    );
    if (count === 0) return false;
    hash.update(chunk.subarray(0, count));
    offset += count;
  }
  return hash.digest("hex");
}

const holdsFile = (path: string, fd: number) =>
  sameEntry(inspect(path), fstatSync(fd, { bigint: true }));

export function createPrivateExclusive(
  pathname: string,
  bytes: Uint8Array,
  windows?: WindowsStaging,
): PrivateCreation {
  const staging = process.platform === "win32" ? windows : undefined;
  const parent = staging ? undefined : admitPrivateParent(dirname(pathname));
  const name = basename(pathname);
  if (["", ".", ".."].includes(name) || !pathname.endsWith(name))
    throw conflict();
  if (staging && /:|[ .]$/.test(name)) throw conflict();
  if (
    parent &&
    Buffer.byteLength(join(quarantineFolder(parent.path), "reservation")) >=
      LINUX_PATH_MAX_BYTES
  )
    throw conflict("Private file parent is too deep for rollback");

  let closeParent: (() => void) | undefined;
  let fd: number | undefined;
  let target: string | undefined;
  let stage: string | undefined;
  let staged = false;
  let linked = false;
  function clearStage(): void {
    if (stage === undefined) return;
    if (staged) {
      const entry = join(stage, "entry");
      if (fd === undefined || !holdsFile(entry, fd)) throw conflict();
      removeDurable(entry);
      staged = false;
    }
    rmdirSync(stage);
    stage = undefined;
  }
  function closeFile(): void {
    const pinned = fd;
    fd = undefined;
    if (pinned !== undefined) closeSync(pinned);
  }
  function release(): void {
    const close = closeParent;
    closeParent = undefined;
    try {
      closeFile();
    } finally {
      close?.();
    }
  }

  const size = bytes.byteLength;
  const digest = createHash("sha256").update(bytes).digest("hex");
  const verifyContents = (pinned: number) =>
    matchesContents(pinned, size, digest);
  function removeWindowsOutput(path: string, pinned: number): void {
    if (!verifyContents(pinned) || !holdsFile(path, pinned)) throw conflict();
    removeDurable(path);
  }

  try {
    const held = staging?.holdPrivateParent(dirname(pathname));
    closeParent = held?.close;
    const path = join(parent?.path ?? held!.path, name);
    target = path;
    if (inspect(path)) throw conflict();
    if (parent) {
      const folder = quarantineFolder(parent.path);
      mkdirSync(folder, 0o700);
      stage = folder;
      verifyPrivateDirectory(stage, parent.info.uid);
    } else {
      stage = mkdtempSync(join(held!.path, ".private-"));
      staging!.secureDirectory(stage);
    }
    const source = join(stage, "entry");
    fd = openSync(source, "wx+", 0o600);
    staged = true;
    if (parent) fchmodSync(fd, 0o600);
    else staging!.verifyFile(source);
    const file = fstatSync(fd, { bigint: true });
    if (
      !file.ino ||
      file.nlink !== 1n ||
      (parent && (file.mode & 0o7777n) !== 0o600n)
    )
      throw conflict();
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    linkSync(source, path);
    linked = true;
    syncParentDirectory(path);
    clearStage();
    if (!holdsFile(path, fd)) {
      linked = false;
      throw conflict();
    }

    return {
      durability: parent ? "confirmed" : "unconfirmed",
      release,
      rollback() {
        const pinned = fd;
        if (pinned === undefined) return;
        try {
          if (parent)
            quarantinePrivateEntry(parent, name, pinned, {
              verifyContents: () => verifyContents(pinned),
            });
          else removeWindowsOutput(path, pinned);
        } catch (error) {
          throw safeFailure(error);
        }
        release();
      },
    };
  } catch (error) {
    try {
      try {
        const pinned = fd;
        if (linked && pinned !== undefined && target !== undefined) {
          if (parent) {
            if (!stage) throw conflict();
            removeCaptured(
              target,
              join(stage, "rollback"),
              fstatSync(pinned, { bigint: true }),
              { ...native, verifyContents: () => verifyContents(pinned) },
            );
            syncParentDirectory(target);
          } else removeWindowsOutput(target, pinned);
        }
      } finally {
        clearStage();
      }
    } catch {
      throw incomplete(
        stage
          ? `staging directory ${basename(stage)}`
          : "output entry may remain",
      );
    } finally {
      release();
    }
    throw safeFailure(error);
  }
}
export function attempt<T>(run: () => T): T | undefined {
  try {
    return run();
  } catch {
    return undefined;
  }
}
export type FallbackRead =
  | { readonly kind: "ok"; readonly text: string; readonly mtimeMs: number }
  | { readonly kind: "oversize" | "hostile" | "missing" };
const unsafe = (info: BigIntStats): boolean =>
  info.isSymbolicLink() || !info.isFile() || info.nlink !== 1n;
export const nodeFallbackFiles = {
  names: (directory: string): string[] | undefined =>
    attempt(() => readdirSync(directory)),
  modified: (path: string): number | undefined =>
    attempt(() => Number(lstatSync(path, { bigint: true }).mtimeMs)),
  read(path: string, maxBytes: number): FallbackRead {
    const leaf = inspect(path);
    if (leaf === undefined) return { kind: "missing" } as const;
    if (unsafe(leaf)) return { kind: "hostile" } as const;
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
    const fd = attempt(() =>
      openSync(path, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0)),
    );
    if (fd === undefined) return { kind: "hostile" } as const;
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n || !sameFile(opened, leaf))
        return { kind: "hostile" } as const;
      if (opened.size > BigInt(maxBytes)) return { kind: "oversize" } as const;
      const buffer = Buffer.alloc(Number(opened.size) + 1);
      let count = 0;
      while (count < buffer.length) {
        const read = readSync(fd, buffer, count, buffer.length - count, null);
        if (read === 0) break;
        count += read;
      }
      if (count > maxBytes) return { kind: "oversize" } as const;
      return {
        kind: "ok" as const,
        text: buffer.subarray(0, count).toString("utf8"),
        mtimeMs: Number(opened.mtimeMs),
      };
    } finally {
      closeSync(fd);
    }
  },
  rename: (from: string, to: string): boolean =>
    attempt(() => {
      renameSync(from, to);
      return true;
    }) ?? false,
  remove: (path: string): void => unlinkSync(path),
  append: (path: string, text: string): void =>
    writeFileSync(path, text, { flag: "a" }),
  quarantine(path: string, line: string, maxBytes: number): void {
    const current = inspect(path);
    if (current !== undefined && unsafe(current)) return;
    const entry = Buffer.from(`${line}\n`);
    const bounded =
      entry.length > maxBytes ? entry.subarray(entry.length - maxBytes) : entry;
    if (Number(current?.size ?? 0n) + bounded.length > maxBytes)
      writeFileSync(path, bounded);
    else writeFileSync(path, bounded, { flag: "a" });
  },
};
export type FallbackFiles = typeof nodeFallbackFiles;

const privateFileRefused = (): Error => new Error("Private file refused");
const privateReadFlags =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

export function readPrivateText(
  directory: string,
  path: string,
  limit: number | "sha256",
  held?: BigIntStats,
  onOpened?: (opened: BigIntStats) => void,
  strictUtf8 = false,
  allowReplaced = false,
  directoryPolicy: "strict" | "allow-setgid-sticky" = "strict",
): string {
  const posix = process.platform !== "win32";
  const uid = process.geteuid?.();
  if (posix) {
    const parent = lstatSync(directory);
    if (
      uid === undefined ||
      !parent.isDirectory() ||
      parent.uid !== uid ||
      (parent.mode & (directoryPolicy === "strict" ? 0o7777 : 0o4777)) !== 0o700
    )
      throw privateFileRefused();
  }
  const fd = openSync(path, privateReadFlags);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (
      !opened.isFile() ||
      (opened.nlink !== 1n && !(allowReplaced && opened.nlink === 0n)) ||
      opened.size >
        BigInt(limit === "sha256" ? Number.MAX_SAFE_INTEGER : limit) ||
      (posix &&
        (uid === undefined ||
          opened.uid !== BigInt(uid) ||
          (opened.mode & 0o7777n) !== 0o600n)) ||
      (held !== undefined && !sameEntry(opened, held))
    )
      throw privateFileRefused();
    onOpened?.(opened);
    if (limit === "sha256") {
      const digest = digestContents(fd, Number(opened.size));
      const current = inspect(path);
      if (
        !digest ||
        !current ||
        !sameEntry(current, opened) ||
        current.ctimeNs !== held?.ctimeNs ||
        current.size !== opened.size
      )
        throw privateFileRefused();
      return digest;
    }
    const buffer = Buffer.alloc(Number(opened.size));
    let filled = 0;
    while (filled < buffer.length) {
      const count = readSync(
        fd,
        buffer,
        filled,
        buffer.length - filled,
        filled,
      );
      if (count <= 0) break;
      filled += count;
    }
    if (allowReplaced) {
      const settled = fstatSync(fd, { bigint: true });
      if (settled.mtimeNs !== opened.mtimeNs || settled.size !== opened.size)
        throw privateFileRefused();
    }
    if (strictUtf8)
      return new TextDecoder("utf-8", { fatal: true }).decode(
        buffer.subarray(0, filled),
      );
    return buffer.toString("utf8", 0, filled);
  } finally {
    closeSync(fd);
  }
}

export function removePrivateTextIf(path: string, expected: string): boolean {
  let text: string;
  try {
    const fd = openSync(path, privateReadFlags);
    try {
      if (!fstatSync(fd).isFile()) return false;
      text = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
  if (text !== expected) return false;
  unlinkSync(path);
  return true;
}

export function readPrivateKeyText(
  deviceRoot: string,
  keyPath: string,
  limit: number,
):
  | {
      readonly kind: "ok";
      readonly text: string;
      readonly identity: BigIntStats;
    }
  | { readonly kind: "absent" | "untrusted" } {
  let identity: BigIntStats | undefined;
  let text: string;
  try {
    text = readPrivateText(deviceRoot, keyPath, limit, undefined, (opened) => {
      identity = opened;
    });
  } catch (error) {
    return { kind: errorCode(error) === "ENOENT" ? "absent" : "untrusted" };
  }
  if (identity === undefined) return { kind: "untrusted" };
  if (process.platform === "win32") {
    let leaf: BigIntStats | undefined;
    let parent: BigIntStats | undefined;
    try {
      leaf = inspect(keyPath);
      parent = inspect(deviceRoot);
    } catch {
      return { kind: "untrusted" };
    }
    if (
      leaf === undefined ||
      leaf.isSymbolicLink() ||
      !leaf.isFile() ||
      !sameFile(leaf, identity) ||
      parent === undefined ||
      !parent.isDirectory() ||
      parent.isSymbolicLink()
    )
      return { kind: "untrusted" };
  }
  return { kind: "ok", text, identity };
}

export function entryIdentity(path: string): BigIntStats | undefined {
  return inspect(path);
}

export function removeSameEntry(path: string, held: BigIntStats): boolean {
  if (!sameEntry(inspect(path), held)) return false;
  unlinkSync(path);
  return true;
}

export const linuxLocalFilesystems: ReadonlySet<number> =
  localPosixAclFilesystems;

export const canonicalPath = (path: string): string =>
  realpathSync.native(path);
const LINUX_O_PATH = 0o10000000;
export const linuxDeviceFs = {
  supported: (): boolean =>
    [
      constants.O_DIRECTORY,
      constants.O_NOFOLLOW,
      constants.O_NONBLOCK,
      constants.O_NOCTTY,
    ].every((flag) => !!flag),
  openDir: (path: string): number =>
    openSync(path, LINUX_O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW),
  openChild: (path: string): number =>
    openSync(
      path,
      constants.O_RDONLY |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK |
        constants.O_NOCTTY,
    ),
  close: (fd: number): void => closeSync(fd),
  fstat: (fd: number): BigIntStats => fstatSync(fd, { bigint: true }),
  readChunk: (fd: number, buffer: Buffer, length: number): number =>
    readSync(fd, buffer, 0, length, null),
  opendir: (path: string): Dir => opendirSync(path),
  readlink: (path: string): string => readlinkSync(path),
  readUtf8: (path: string): string => readFileSync(path, "utf8"),
  statfsType: (path: string): number => statfsSync(path).type >>> 0,
};

export function sharedOrForeign(
  path: string,
  kind: "file" | "folder",
): boolean {
  if (!process.geteuid) return false;
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return false;
  return (
    !(kind === "file" ? entry.isFile() : entry.isDirectory()) ||
    entry.uid !== process.geteuid() ||
    (entry.mode & 0o077) !== 0
  );
}

export function privateNames(root: string): string[] {
  return readdirSync(root);
}

export function readSameBytes(path: string, info: BigIntStats): Uint8Array {
  const fd = openSync(
    path,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    const current = fstatSync(fd, { bigint: true });
    if (!sameFile(info, current) || info.size !== current.size)
      throw conflict();
    const bytes = new Uint8Array(Number(info.size));
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!n) throw conflict();
      offset += n;
    }
    if (fstatSync(fd, { bigint: true }).size !== info.size) throw conflict();
    return bytes;
  } finally {
    closeSync(fd);
  }
}

export async function stagePrivateBytes<T>(
  path: string,
  write: (fd: number, held: BigIntStats) => Promise<T>,
): Promise<T> {
  const fd = createPrivateFile(path, false);
  let failed = false;
  try {
    const result = await write(fd, fstatSync(fd, { bigint: true }));
    fsyncSync(fd);
    return result;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    finishUpload(failed, () => closeSync(fd));
  }
}

export function finishUpload(failed: boolean, cleanup: () => void): void {
  try {
    cleanup();
  } catch (error) {
    if (!failed) throw error;
  }
}

export function createPrivateRunDirectory(root: string): string {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return mkdtempSync(join(root, "run-"));
}

export function removePrivateTreeNow(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

export function removePrivateTree(path: string): Promise<void> {
  return rm(path, { recursive: true, force: true });
}

interface FolderEntry {
  name: string;
  kind: "file" | "folder" | "link" | "other";
  size?: number;
  modifiedMs?: number;
}
type EntryKind = Pick<
  import("node:fs").Stats,
  "isFile" | "isDirectory" | "isSymbolicLink"
>;
export function folderEntryKind(
  entry: EntryKind,
  info?: EntryKind,
): FolderEntry["kind"] {
  const item = info ?? entry;
  return item.isSymbolicLink()
    ? "link"
    : item.isDirectory()
      ? "folder"
      : item.isFile()
        ? "file"
        : "other";
}
async function* folderNames(folder: string) {
  for await (const entry of await opendir(folder, {
    encoding: "buffer" as BufferEncoding,
    bufferSize: 1,
  }))
    yield Buffer.isBuffer(entry) ? entry : Buffer.from(entry.name);
}
function displayName(raw: Buffer, requireUtf8: boolean) {
  const name = raw.toString();
  if (Buffer.from(name).equals(raw)) return { name, valid: true };
  if (requireUtf8) throw creationRefused();
  const escaped = raw
    .toString("latin1")
    .replace(
      /[^\x20-\x5b\x5d-\x7e]/g,
      (c) => "\\x" + c.charCodeAt(0).toString(16).padStart(2, "0"),
    );
  return { name: escaped + " [invalid UTF-8 / Forge cannot open]" };
}

type ListedName = Pick<FolderEntry, "name" | "kind"> & { valid?: boolean };

async function* directoryItems(folder: string) {
  for await (const entry of await opendir(folder, {
    encoding: "buffer" as BufferEncoding,
    bufferSize: 256,
  })) {
    const raw = Buffer.isBuffer(entry) ? entry : Buffer.from(entry.name);
    yield {
      ...displayName(raw, false),
      kind: Buffer.isBuffer(entry)
        ? ("other" as const)
        : folderEntryKind(entry),
    };
  }
}

export class FolderListingLimit extends Error {}

const compareNames = (a: { name: string }, b: { name: string }) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

export async function sortedFolderNames(
  folder: string,
  signal: AbortSignal,
  read: (
    path: string,
  ) => AsyncIterable<ListedName> | Iterable<ListedName> = directoryItems,
  limits: { entries: number; bytes: number } = {
    entries: 100_000,
    bytes: 32 * 1024 * 1024,
  },
): Promise<ListedName[]> {
  const items: ListedName[] = [];
  let bytes = 0;
  for await (const item of read(folder)) {
    signal.throwIfAborted();
    bytes += Buffer.byteLength(item.name);
    if (items.length >= limits.entries || bytes > limits.bytes)
      throw new FolderListingLimit("Folder listing limit exceeded");
    items.push(item);
  }
  return items.sort(compareNames);
}

export async function checkFolderRead(folder: string): Promise<void> {
  await (await opendir(folder)).close();
}

export async function listedEntry(
  folder: string,
  { name, kind, valid }: ListedName,
): Promise<FolderEntry> {
  if (!valid) return { name, kind: "other" };
  const info = await lstat(join(folder, name)).catch(() => undefined);
  return info
    ? {
        name,
        kind: folderEntryKind(info),
        size: info.size,
        modifiedMs: info.mtimeMs,
      }
    : { name, kind };
}

export async function folderPage(
  folder: string,
  after: string,
  limit: number,
  allowed?: (name: string) => boolean,
  requireUtf8: boolean = false,
  names: (
    folder: string,
  ) => AsyncIterable<Buffer> | Iterable<Buffer> = folderNames,
): Promise<{ entries: FolderEntry[]; cursor?: string }> {
  let kinds: Promise<import("node:fs").Dirent[]> | undefined;
  const kept: Buffer[] = [];
  if (requireUtf8) {
    for await (const raw of names(folder)) {
      if (kept.length === limit) return { entries: [], cursor: "" };
      kept.push(raw);
    }
  }
  const found = (
    requireUtf8 ? kept : await readdir(folder, { encoding: "buffer" })
  )
    .map((raw) => displayName(raw, requireUtf8))
    .filter(({ name }) => name > after && (!allowed || allowed(name)))
    .sort(compareNames);
  const entries = await Promise.all(
    found.slice(0, limit).map(async (item): Promise<FolderEntry> => {
      const { name } = item;
      if (requireUtf8 || !item.valid) return { name, kind: "other" };
      const info = await lstat(join(folder, name)).catch(() => undefined);
      const entry =
        info ??
        (await (kinds ??= readdir(folder, { withFileTypes: true }))).find(
          (e) => e.name === name,
        );
      return {
        name,
        kind: entry ? folderEntryKind(entry) : "other",
        ...(info && { size: info.size, modifiedMs: info.mtimeMs }),
      };
    }),
  );
  return {
    entries,
    ...(found.length > limit && { cursor: found[limit - 1]!.name }),
  };
}

export const openWindowsRead = (path: string): number => openSync(path, "r");
function requireBytes(chunk: unknown): Uint8Array {
  if (types.isUint8Array(chunk)) return chunk;
  void Promise.resolve(chunk).catch(() => {});
  throw new TypeError();
}

async function* interruptible(
  source: AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
) {
  const iterator = source[Symbol.asyncIterator]();
  const advance = iterator.next.bind(iterator);
  const cancelled = Symbol();
  async function next() {
    if (!signal) return advance();
    const stopped = Promise.withResolvers<typeof cancelled>();
    const abort = () => stopped.resolve(cancelled);
    signal.addEventListener("abort", abort, { once: true });
    try {
      const started = advance();
      if (signal.aborted) abort();
      return await Promise.race([started, stopped.promise]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
  let close = true;
  try {
    while (true) {
      signal?.throwIfAborted();
      close = false;
      const step = await next();
      if (step === cancelled) {
        close = true;
        signal?.throwIfAborted();
        return;
      }
      if (step.done) return;
      close = true;
      yield requireBytes(step.value);
    }
  } finally {
    if (close)
      void Promise.resolve()
        .then(() => iterator.return?.())
        .catch(() => {});
  }
}

export class FileCleanupError extends Error {}
export class PublishedFileError extends FileCleanupError {}

async function* sourceChunks(
  source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  signal?: AbortSignal,
) {
  try {
    if (Symbol.asyncIterator in source) {
      yield* interruptible(source, signal);
    } else {
      for (const chunk of source) {
        yield requireBytes(chunk);
        signal?.throwIfAborted();
      }
    }
  } catch {
    throw new Error("File source failed.");
  }
}

type CopyGuard = {
  directory(path: string, created: boolean): void;
  file(path: string): void;
  holdDirectory?(path: string): () => void;
};
const creationRefused = () =>
  Object.assign(new Error("File creation refused."), { code: "policy" });
export function checkCopyParent(target: string): string {
  const parent = dirname(target);
  const info = statSync(parent);
  if (process.platform !== "win32") {
    if (info.uid !== process.getuid?.()) throw creationRefused();
    if (info.mode & 0o022)
      throw Object.assign(creationRefused(), { code: "writableParent" });
  }
  return parent;
}
export function guardedDirectory(
  path: string,
  guard?: CopyGuard,
): (remove?: boolean) => void {
  if (!guard?.holdDirectory) throw creationRefused();
  createPrivateDirectory(path);
  const folder = lstatSync(path, { bigint: true });
  let release: (() => void) | undefined;
  function close(remove = true) {
    release?.();
    if (remove && sameEntry(inspect(path), folder)) rmdirSync(path);
  }
  try {
    release = guard.holdDirectory(path);
    guard.directory(path, true);
    if (!sameEntry(inspect(path), folder) || readdirSync(path).length)
      throw creationRefused();
    return close;
  } catch (error) {
    try {
      close();
    } catch {
      throw new FileCleanupError("Device file cleanup failed.");
    }
    throw error;
  }
}
export async function writeVerified(
  target: string,
  source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  bytes: number,
  sha256: string,
  check: () => void,
  guard?: CopyGuard,
  signal?: AbortSignal,
  operations?: {
    syncParent?: typeof syncParentDirectory;
    remove?: typeof removeSameEntry;
    write?: (fd: number, chunk: Uint8Array) => number;
  },
): Promise<void> {
  const parent = checkCopyParent(target);
  const changed = Object.assign(new Error("File contents changed."), {
    code: "changed",
  });
  let published = false;
  const stage = join(parent, ".mesh-copy-" + randomUUID());
  const windows = process.platform === "win32";
  const temp = windows ? join(stage, "data") : stage;
  let cleanupStage: (() => void) | undefined;
  let fd: number | undefined;
  try {
    if (windows) cleanupStage = guardedDirectory(stage, guard);
    fd = createPrivateFile(temp, false);
    if (windows) guard!.file(temp);
    const hash = createHash("sha256");
    let total = 0;
    const write = operations?.write ?? writeSync;
    for await (const chunk of sourceChunks(source, signal)) {
      check();
      total += chunk.length;
      if (total > bytes) throw changed;
      if (write(fd, chunk) !== chunk.length)
        throw new Error("Incomplete write.");
      hash.update(chunk);
    }
    if (total !== bytes || hash.digest("hex") !== sha256) throw changed;
    fsyncSync(fd);
    check();
    const held = linuxDeviceFs.fstat(fd);
    if (!sameEntry(inspect(temp), held) || held.nlink !== 1n)
      throw creationRefused();
    const syncFailed = () => {
      published = true;
      throw new PublishedFileError("Device file directory sync failed.");
    };
    publishExclusive(temp, target, syncFailed, operations?.syncParent);
    published = true;
  } finally {
    cleanup();
  }
  function cleanup() {
    try {
      const remove = operations?.remove ?? removeSameEntry;
      try {
        if (fd !== undefined && remove(temp, linuxDeviceFs.fstat(fd)))
          syncParentDirectory(target);
      } finally {
        if (fd !== undefined) closeSync(fd);
        cleanupStage?.();
      }
    } catch {
      const Failure = published ? PublishedFileError : FileCleanupError;
      throw new Failure("Device file cleanup failed.");
    }
  }
}

export function directoryMarker(
  root: string,
  id: string,
): {
  reserve(now: number, interval: number): boolean;
  stamp(): number | undefined;
  exists(): boolean;
  mark(): void;
  clear(): void;
} {
  const path = join(root, id);
  return {
    reserve(now, interval) {
      try {
        const previous = lstatSync(path, { throwIfNoEntry: false });
        if (previous) {
          if (
            !previous.isDirectory() ||
            (now >= previous.mtimeMs && now - previous.mtimeMs < interval)
          )
            return false;
          rmdirSync(path);
        }
        mkdirSync(path, { mode: 0o700 });
        lutimesSync(path, new Date(now), new Date(now));
        return true;
      } catch {
        return false;
      }
    },
    exists: () => existsSync(path),
    stamp: () => lstatSync(path, { throwIfNoEntry: false })?.mtimeMs,
    mark() {
      if (!mkdirSync(path, { recursive: true, mode: 0o700 }))
        lutimesSync(path, new Date(), new Date());
    },
    clear: () => {
      try {
        rmdirSync(path);
      } catch {
        return;
      }
    },
  };
}
