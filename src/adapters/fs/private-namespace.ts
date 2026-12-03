import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { ForgeFailure } from "../../contract/failure.ts";
import { syncParentDirectory } from "./durable-io.ts";

const linuxFilesystem = {
  ext: 0xef53,
  xfs: 0x58465342,
  btrfs: 0x9123683e,
  tmpfs: 0x01021994,
};
const localPosixAclFilesystems = new Set(Object.values(linuxFilesystem));

type Entry = fs.BigIntStats;
const inspect = (path: string): Entry | undefined =>
  fs.lstatSync(path, { bigint: true, throwIfNoEntry: false });
interface NamespaceIo {
  rename: typeof fs.renameSync;
  unlink: typeof fs.unlinkSync;
  syncParent: typeof syncParentDirectory;
}

const native: NamespaceIo = {
  rename: fs.renameSync,
  unlink: fs.unlinkSync,
  syncParent: syncParentDirectory,
};

interface PrivateParent {
  readonly path: string;
  readonly info: Entry;
}

function conflict(): ForgeFailure {
  return new ForgeFailure(
    {
      code: "ACCOUNT_INTEGRITY",
      message: "Private file namespace operation refused",
      retry: "never",
    },
    "private-create-conflict",
  );
}

function sameEntry(found: Entry | undefined, held: Entry): boolean {
  return (
    found !== undefined &&
    found.ino !== 0n &&
    found.ino === held.ino &&
    found.dev === held.dev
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
  const trustedAncestorOwners = new Set([owner, 0n]);
  try {
    for (const directory of chain.reverse()) {
      const info = inspect(directory);
      if (
        !info?.isDirectory() ||
        !trustedAncestorOwners.has(info.uid) ||
        ((info.mode & 0o022n) !== 0n && (info.mode & 0o1000n) === 0n) ||
        !localPosixAclFilesystems.has(fs.statfsSync(directory).type >>> 0)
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
  const reservation = directory ? undefined : fs.openSync(target, "wx", 0);
  if (directory) fs.mkdirSync(target, 0);
  try {
    if (reservation !== undefined) fs.closeSync(reservation);
    io.rename(captured, target);
  } catch (error) {
    const marker = join(dirname(captured), "reservation");
    fs.renameSync(target, marker);
    if (directory) fs.rmdirSync(marker);
    else fs.unlinkSync(marker);
    throw error;
  }
  io.syncParent(captured);
  io.syncParent(target);
}

function removeCaptured(
  target: string,
  captured: string,
  expected: fs.BigIntStats,
  io: NamespaceIo,
) {
  io.rename(target, captured);
  try {
    io.syncParent(captured);
    io.syncParent(target);
    if (!sameEntry(inspect(captured), expected)) throw conflict();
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
      throw new ForgeFailure(
        {
          code: "ACCOUNT_INTEGRITY",
          message: "Private file removed; live name could not be verified",
          retry: "never",
        },
        "private-create-rollback-live-name-unconfirmed",
      );
  }
  if (failed) {
    const message = "Private file removed with unconfirmed durability";
    throw new ForgeFailure(
      {
        code: "ACCOUNT_INTEGRITY",
        message: replaced ? `${message}; replacement preserved` : message,
        retry: "never",
      },
      "private-create-rollback-durability-unconfirmed",
    );
  }
  if (replaced) throw conflict();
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
  let expected: fs.BigIntStats;
  try {
    expected = fs.fstatSync(originalFd, { bigint: true });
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
  const folder = join(checked.path, `.private-${randomUUID()}`);
  const captured = join(folder, "entry");
  const io = { ...native, ...hooks };

  try {
    if (!inspect(target)) throw conflict();
    fs.mkdirSync(folder, 0o700);
    let verified = false;
    let removed = false;
    let failure: { error: unknown } | undefined;
    try {
      fs.chmodSync(folder, 0o700);
      const info = inspect(folder);
      if (
        !info?.isDirectory() ||
        info.uid !== checked.info.uid ||
        (info.mode & 0o7777n) !== 0o700n
      )
        throw conflict();
      verified = true;
      removeCaptured(target, captured, expected, io);
      removed = true;
      io.syncParent(captured);
    } catch (error) {
      failure = { error };
    }
    try {
      if (!verified || !inspect(captured)) {
        fs.rmdirSync(folder);
        io.syncParent(target);
      }
    } catch (error) {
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

export { conflict, inspect, sameEntry };
