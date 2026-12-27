import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { statfs } from "node:fs/promises";
import type { BigIntStats, BigIntStatsFs } from "node:fs";
import { isAbsolute, join, relative, sep, win32 } from "node:path";
import { fileLimitExceeded } from "../../core/config/files.ts";
import { sameFile } from "./durable-io.ts";

/** Bounded pathname mitigation, not directory-handle-relative, race-free access. */
export function nodeProjectFiles(
  root: string,
  options: { beforeOpen?: () => void; strict?: boolean } = {},
) {
  return {
    read(path: string, maxBytes: number, prefix = false): Uint8Array {
      const refuse = (why: string): never => {
        throw new Error(`refusing "${path}": ${why}`);
      };
      if (isAbsolute(path) || win32.isAbsolute(path))
        refuse("absolute path is outside the project root");
      const segments = path.split("/").filter((s) => s !== "" && s !== ".");
      if (segments.some((s) => s === ".." || s.includes("\\")))
        refuse("path leaves the project root");
      const realRoot = realpathSync.native(root);
      const walked = new Map<string, BigIntStats>();
      const remember = (entry: string): BigIntStats => {
        const info = lstatSync(entry, { bigint: true });
        if (options.strict && (info.isSymbolicLink() || info.ino === 0n))
          refuse("unsafe project path component");
        walked.set(entry, info);
        return info;
      };
      let current = realRoot;
      remember(current);
      for (const [index, segment] of segments.entries()) {
        current = join(current, segment);
        if (!remember(current).isSymbolicLink()) continue;
        if (index === segments.length - 1)
          refuse("symlinked file is not followed");
        let target: string;
        try {
          target = realpathSync.native(current);
        } catch {
          return refuse("dangling symlink");
        }
        const rel = relative(realRoot, target);
        if (/^\.\.(?:[\\/]|$)/.test(rel) || isAbsolute(rel))
          refuse("symlink target is outside the project root");
        current = realRoot;
        for (const part of rel.split(sep).filter(Boolean)) {
          current = join(current, part);
          remember(current);
        }
      }
      const leaf = walked.get(current)!;
      // Opening a FIFO with no writer blocks forever, so refuse a special file before opening it.
      if (!leaf.isFile() && (options.strict || !leaf.isDirectory()))
        refuse("not a regular file");
      options.beforeOpen?.();
      const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
      const fd = openSync(
        current,
        options.strict ? O_RDONLY | O_NOFOLLOW | O_NONBLOCK : "r",
      );
      try {
        const opened = fstatSync(fd, { bigint: true });
        if (
          !sameFile(opened, leaf) ||
          [...walked].some(
            ([entry, info]) =>
              !sameFile(info, lstatSync(entry, { bigint: true })),
          )
        )
          refuse("project root or file changed during open");
        if (!prefix && opened.size > maxBytes)
          throw fileLimitExceeded(path, maxBytes);
        const readLimit = options.strict
          ? Math.min(Number(opened.size), maxBytes)
          : maxBytes;
        const buffer = Buffer.allocUnsafe(readLimit + 1);
        let count = 0;
        while (count <= readLimit) {
          const read = readSync(fd, buffer, count, buffer.length - count, null);
          if (read === 0) break;
          count += read;
        }
        if (prefix && count > maxBytes) return buffer.subarray(0, maxBytes);
        if (count > maxBytes) throw fileLimitExceeded(path, maxBytes);
        if (
          options.strict &&
          (count !== readLimit ||
            fstatSync(fd, { bigint: true }).size !== opened.size)
        )
          refuse("file size changed during read");
        return buffer.subarray(0, count);
      } finally {
        closeSync(fd);
      }
    },
  };
}

export function nodeProjectFileNoFollow(
  root: string,
  path: string,
  maxBytes: number,
  options: { beforeOpen?: () => void } = {},
): Uint8Array | undefined {
  if (isAbsolute(path) || win32.isAbsolute(path)) return undefined;
  const segments = path.split("/").filter((s) => s !== "" && s !== ".");
  if (
    segments.length === 0 ||
    segments.some((s) => s === ".." || s.includes("\\") || s.includes("\0"))
  )
    return undefined;
  let realRoot: string;
  try {
    realRoot = realpathSync.native(root);
  } catch {
    return undefined;
  }
  const walked = new Map<string, BigIntStats>();
  const remember = (entry: string): BigIntStats | undefined => {
    try {
      const info = lstatSync(entry, { bigint: true });
      walked.set(entry, info);
      return info;
    } catch {
      return undefined;
    }
  };
  let current = realRoot;
  if (remember(current) === undefined) return undefined;
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment);
    const info = remember(current);
    if (info === undefined) return undefined;
    if (!info.isSymbolicLink()) continue;
    if (index === segments.length - 1) return undefined;
    let target: string;
    try {
      target = realpathSync.native(current);
    } catch {
      return undefined;
    }
    const rel = relative(realRoot, target);
    if (/^\.\.(?:[\\/]|$)/.test(rel) || isAbsolute(rel)) return undefined;
    current = realRoot;
    for (const part of rel.split(sep).filter(Boolean)) {
      current = join(current, part);
      if (remember(current) === undefined) return undefined;
    }
  }
  const leaf = walked.get(current);
  if (leaf === undefined || !leaf.isFile()) return undefined;
  options.beforeOpen?.();
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
  let fd: number;
  try {
    fd = openSync(current, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || !sameFile(opened, leaf)) return undefined;
    for (const [entry, info] of walked) {
      let now: BigIntStats;
      try {
        now = lstatSync(entry, { bigint: true });
      } catch {
        return undefined;
      }
      if (entry === current && now.isSymbolicLink()) return undefined;
      if (!sameFile(info, now)) return undefined;
    }
    if (opened.size > BigInt(maxBytes)) return undefined;
    const buffer = Buffer.allocUnsafe(Number(opened.size) + 1);
    let count = 0;
    while (count < buffer.length) {
      const read = readSync(fd, buffer, count, buffer.length - count, null);
      if (read === 0) break;
      count += read;
    }
    if (count !== Number(opened.size)) return undefined;
    return buffer.subarray(0, count);
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

export interface ProjectPathProbe {
  realRoot(): string | undefined;
  realPath(path: string): string | undefined;
  isSymlink(path: string): boolean | undefined;
}

export function nodeProjectPathProbe(projectRoot: string): ProjectPathProbe {
  return {
    realRoot() {
      try {
        return realpathSync(projectRoot);
      } catch {
        return undefined;
      }
    },
    realPath(path) {
      try {
        return realpathSync(join(projectRoot, path));
      } catch {
        return undefined;
      }
    },
    isSymlink(path) {
      try {
        return lstatSync(join(projectRoot, path)).isSymbolicLink();
      } catch {
        return undefined;
      }
    },
  };
}

export function diskSpace(path: string): Promise<BigIntStatsFs> {
  return statfs(path, { bigint: true });
}
