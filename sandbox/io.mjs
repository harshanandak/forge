import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";

const limit = 1024 * 1024;
export const systemEnvironment = Object.freeze({
  PATH: "/usr/local/bin:/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
});
export const readPath = (path) => lstatSync(path, { throwIfNoEntry: false });

export function readText(path, checkMode = false) {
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
      (checkMode && (stat.mode & 0o022) !== 0)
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
    return new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(0, length),
    );
  } finally {
    closeSync(fd);
  }
}

export function command(executable, args, options = {}) {
  return spawnSync(executable, args, {
    encoding: "utf8",
    env: systemEnvironment,
    ...options,
    maxBuffer: limit,
    timeout: 30_000,
    stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
}
