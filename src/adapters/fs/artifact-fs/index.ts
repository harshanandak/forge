import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  BlobError,
  checkedBody,
  checkRead,
  batchStat,
  type ReadOptions,
  checkKey,
  receiveBlob,
  type ArtifactStore,
} from "../../../ports/artifact-store.ts";
import {
  finishUpload,
  createPrivateDirectory,
  stagePrivateBytes,
  readSameBytes,
  privateNames,
  entryIdentity,
  errorCode,
  publishExclusive,
  removeDurable,
  sameFile,
  untrustedFileReason,
  writeAllSync,
} from "../durable-io.ts";

export interface ArtifactFolderGuard {
  directory(path: string, created: boolean): void;
  file(path: string): void;
}

const publishChecks = 20;
const publishCheckDelayMs = 5;

function unavailable(): never {
  throw new BlobError("BLOB_UNAVAILABLE");
}

function directory(
  root: string,
): NonNullable<ReturnType<typeof entryIdentity>> {
  const parent = dirname(root);
  if (parent !== root) directory(parent);
  const info = entryIdentity(root);
  if (!info?.isDirectory()) unavailable();
  return info;
}

function privateFolder(root: string, guard?: ArtifactFolderGuard) {
  directory(dirname(root));
  let created = false;
  if (!entryIdentity(root)) {
    try {
      createPrivateDirectory(root);
      created = true;
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
  }
  const info = directory(root);
  if (
    process.platform !== "win32" &&
    (info.uid !== BigInt(process.getuid?.() ?? -1) ||
      (info.mode & 0o077n) !== 0n)
  )
    unavailable();
  guard?.directory(root, created);
  return info;
}

const stageName =
  /^\.stage-([1-9]\d{0,9})-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

const leftoverAgeMs = 3_600_000;

function processGone(pid: number) {
  if (!(pid <= 0x7fffffff)) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return errorCode(error) === "ESRCH";
  }
}

function listed(root: string) {
  try {
    return privateNames(root);
  } catch {
    return [];
  }
}

function removeLeftovers(root: string, verify: () => void) {
  for (const name of listed(root)) {
    const pid = Number(stageName.exec(name)?.[1] ?? NaN);
    if (!processGone(pid)) continue;
    try {
      const path = join(root, name);
      const info = entryIdentity(path);
      if (!info?.isFile() || Date.now() - Number(info.mtimeMs) < leftoverAgeMs)
        continue;
      verify();
      removeDurable(path);
    } catch {
      continue;
    }
  }
}

function singleEntry(
  path: string,
  info: NonNullable<ReturnType<typeof entryIdentity>>,
) {
  if (info.nlink === 1n) return true;
  if (info.nlink !== 2n) return false;
  const root = dirname(path);
  for (const name of privateNames(root)) {
    if (!stageName.test(name)) continue;
    const stage = entryIdentity(join(root, name));
    if (stage && sameFile(stage, info)) return true;
  }
  const current = entryIdentity(path);
  return current?.nlink === 1n && sameFile(current, info);
}

async function publicationSettled(path: string) {
  for (let check = 0; check < publishChecks; check++) {
    if (entryIdentity(path)?.nlink !== 2n) return;
    await delay(publishCheckDelayMs);
  }
}

function trusted(path: string, guard?: ArtifactFolderGuard) {
  const info = entryIdentity(path);
  if (!info) throw new BlobError("BLOB_MISSING");
  if (
    !info.isFile() ||
    !singleEntry(path, info) ||
    untrustedFileReason(path) ||
    (process.platform !== "win32" && (info.mode & 0o077n) !== 0n)
  )
    unavailable();
  guard?.file(path);
  return info;
}

function read(path: string, options: ReadOptions, guard?: ArtifactFolderGuard) {
  const info = trusted(path, guard);
  checkRead(Number(info.size), options);
  return readSameBytes(path, info);
}

function deviceStoreRoot(folder: string) {
  const path = resolve(folder);
  try {
    return join(realpathSync.native(dirname(path)), basename(path));
  } catch {
    return undefined;
  }
}

export function folderArtifactStore(
  folder: string,
  platform: NodeJS.Platform = process.platform,
  guard?: ArtifactFolderGuard,
  parent: "strict" | "device" = "strict",
): ArtifactStore {
  const root = parent === "device" ? deviceStoreRoot(folder) : resolve(folder);
  if (
    !root ||
    (!guard && (process.platform === "win32" || platform === "win32"))
  ) {
    const refuse = () =>
      Promise.reject<never>(new BlobError("BLOB_UNAVAILABLE"));
    return {
      stat: refuse,
      batchStat: refuse,
      get: refuse,
      delete: refuse,
      put: refuse,
    };
  }

  const access = async <T>(
    key: string,
    missing: (() => T) | undefined,
    operation: (path: string, verify: () => void) => T | Promise<T>,
  ): Promise<T> => {
    checkKey(key);
    try {
      if (missing) {
        directory(dirname(root));
        if (!entryIdentity(root)) return missing();
      }
      const path = join(root, key);
      if (guard) await publicationSettled(path);
      const info = privateFolder(root, guard);
      const verify = () => {
        if (!sameFile(info, directory(root))) unavailable();
      };
      return await operation(path, verify);
    } catch (error) {
      if (error instanceof BlobError) throw error;
      unavailable();
    }
  };
  const stat: ArtifactStore["stat"] = (key) =>
    access(
      key,
      () => undefined,
      (path) => {
        try {
          return { key, size: Number(trusted(path, guard).size) };
        } catch (error) {
          if (error instanceof BlobError && error.code === "BLOB_MISSING")
            return undefined;
          throw error;
        }
      },
    );
  return {
    stat,
    batchStat(keys) {
      return batchStat(keys, stat);
    },
    put(key, input, options) {
      return access(key, undefined, async (path, verify) => {
        removeLeftovers(root, verify);
        const stage = join(root, `.stage-${process.pid}-${randomUUID()}`);
        let held: ReturnType<typeof entryIdentity>;
        function verifyStage() {
          verify();
          const current = entryIdentity(stage);
          if (!held || !current || !sameFile(current, held)) unavailable();
        }
        let failed = false;
        try {
          const result = await stagePrivateBytes(stage, (fd, identity) => {
            held = identity;
            return receiveBlob(input, options, (chunk) => {
              try {
                writeAllSync(fd, chunk);
              } catch {
                unavailable();
              }
            });
          });
          verifyStage();
          guard?.file(stage);
          if (options.signal?.aborted)
            throw new BlobError("BLOB_UPLOAD_INTERRUPTED");
          options.beforePublish?.();
          try {
            publishExclusive(stage, path);
            return { ...result, created: true };
          } catch (error) {
            if (errorCode(error) !== "EEXIST") throw error;
            if (guard) await publicationSettled(path);
            verify();
            if (trusted(path, guard).size !== BigInt(result.size))
              throw new BlobError("BLOB_DIGEST_MISMATCH");
            checkedBody(read(path, options), options);
            return { ...result, created: false };
          }
        } catch (error) {
          failed = true;
          throw error;
        } finally {
          if (held) {
            finishUpload(failed, () => {
              verifyStage();
              removeDurable(stage);
            });
          }
        }
      });
    },
    get(key, options) {
      return access(
        key,
        () => {
          throw new BlobError("BLOB_MISSING");
        },
        (path) => checkedBody(read(path, options, guard), options),
      );
    },
    delete(key, beforeDelete) {
      return access(
        key,
        () => false,
        (path) => {
          try {
            trusted(path, guard);
            beforeDelete?.();
            removeDurable(path);
            return true;
          } catch (error) {
            if (
              errorCode(error) === "ENOENT" ||
              errorCode(error) === "BLOB_MISSING"
            )
              return false;
            throw error;
          }
        },
      );
    },
  };
}
