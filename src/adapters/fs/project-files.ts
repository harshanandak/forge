import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import type { BigIntStats } from "node:fs";
import { isAbsolute, join, relative, sep, win32 } from "node:path";
import { fileLimitExceeded } from "../../core/config/files.ts";
import { sameFile } from "./durable-io.ts";

/** Bounded pathname mitigation, not directory-handle-relative, race-free access. */
export function nodeProjectFiles(
  root: string,
  options: { beforeOpen?: () => void; strict?: boolean } = {},
) {
  return {
    read(path: string, maxBytes: number): Uint8Array {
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
        if (opened.size > maxBytes) throw fileLimitExceeded(path, maxBytes);
        const readLimit = options.strict ? Number(opened.size) : maxBytes;
        const buffer = Buffer.allocUnsafe(readLimit + 1);
        let count = 0;
        while (count <= readLimit) {
          const read = readSync(fd, buffer, count, buffer.length - count, null);
          if (read === 0) break;
          count += read;
        }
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

/** Link-aware path probes for context docs; the containment policy stays with the caller. */
export interface ProjectPathProbe {
  /** Real path of the project root, or undefined when it cannot be resolved. */
  realRoot(): string | undefined;
  /** Real path of a project-relative path, or undefined when it is missing or unresolvable. */
  realPath(path: string): string | undefined;
  /** True when the path is a symlink; undefined when it cannot be inspected (fail closed). */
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
