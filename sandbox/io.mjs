import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const limit = 1024 * 1024;
export function readPath(path, inspect = lstatSync) {
  try {
    return inspect(path);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    return undefined;
  }
}

export function readBytes(path, allows) {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > limit ||
      (allows && !allows(stat))
    ) {
      throw new Error("Unsafe file");
    }
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length !== stat.size)
      throw new Error("File size changed during inspection");
    return bytes.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}

export const decodeText = (bytes) =>
  new TextDecoder("utf-8", { fatal: true }).decode(bytes);
export const readText = (path) => decodeText(readBytes(path));

export function withPinnedDirectory(directory, inspect, allows) {
  const fd = openSync(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const pinned = "/proc/self/fd/" + fd;
    if (
      realpathSync.native(pinned) !== resolve(directory) ||
      (allows && !allows(fstatSync(fd)))
    )
      throw new Error("Unverified file directory");
    return inspect(pinned);
  } finally {
    closeSync(fd);
  }
}

export function readPinnedBytes(path) {
  return withPinnedDirectory(dirname(path), (pinned) =>
    readBytes(
      join(pinned, basename(path)),
      (stat) => (stat.mode & 0o022) === 0,
    ),
  );
}
