// Project files on the local filesystem through node:fs, rooted at the project: the Node
// implementation of the ConfigFiles port. Paths arrive project-relative with "/" separators.
//
// Every operation resolves its path against the REAL project root first and refuses anything that
// lands outside it: `..`, absolute paths, and symlinks (or junctions) in any component whose target
// leaves the root — including dangling ones. A symlinked final component is never followed for
// reads or writes, and writes replace the target atomically (exclusive temp file in the same
// directory, then rename).
import {
  closeSync,
  createReadStream,
  existsSync,
  fstatSync,
  fsyncSync,
  type BigIntStats,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  opendirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  type FSWatcher,
  watch,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep,
  win32,
} from "node:path";
import type { ConfigFiles } from "../../core/config/files.ts";
import {
  MAX_CONFIG_FILE_BYTES,
  MAX_LOCK_FILE_BYTES,
  removeConflict,
} from "../../core/config/files.ts";
import { ForgeFailure } from "../../contract/failure.ts";
import { refuse } from "../../core/trust/index.ts";
import {
  attempt,
  createPrivateDirectory,
  createPrivateFile,
  errorCode,
  publishExclusive,
  publishExclusiveVisible,
  removeDurable,
  replaceDurable,
  sameFile,
  syncParentDirectory,
} from "./durable-io.ts";
import { nodeProjectFiles } from "./project-files.ts";

function escape(path: string, why: string): Error {
  return new Error(`refusing "${path}": ${why}`);
}

export const realpath = (path: string): string => realpathSync.native(path);

function within(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate);
  return !/^\.\.(?:[\\/]|$)/.test(rel) && !isAbsolute(rel);
}

/** How a symlink in the LAST component is treated: followed (list), refused, or left alone (remove). */
type FinalLink = "follow" | "refuse" | "keep" | "refuse-all";

export function resolveIn(
  root: string,
  path: string,
  finalLink: FinalLink,
): string {
  if (isAbsolute(path) || win32.isAbsolute(path))
    throw escape(path, "absolute path is outside the project root");
  const segments = path.split("/").filter((s) => s !== "" && s !== ".");
  if (segments.some((s) => s === ".." || s.includes("\\")))
    throw escape(path, "path leaves the project root");

  let realRoot: string;
  try {
    realRoot = realpath(root);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    return join(resolve(root), ...segments); // no root yet: nothing in it can be a link
  }

  let current = realRoot;
  for (const [index, segment] of segments.entries()) {
    const next = join(current, segment);
    const last = index === segments.length - 1;
    let info;
    try {
      info = lstatSync(next);
    } catch (error) {
      if (errorCode(error) === "ENOENT")
        return join(next, ...segments.slice(index + 1)); // the rest does not exist yet
      throw error;
    }
    if (!info.isSymbolicLink()) {
      current = next;
      continue;
    }
    if (last && finalLink === "keep") return next;
    if (finalLink === "refuse-all" || (last && finalLink === "refuse"))
      throw escape(path, "symlinked file is not followed");
    let real: string;
    try {
      real = realpath(next);
    } catch {
      throw escape(path, "dangling symlink");
    }
    if (!within(realRoot, real))
      throw escape(path, "symlink target is outside the project root");
    current = real;
  }
  return current;
}

const MAX_LINKS_FOLLOWED = 40;

function pathParts(path: string): string[] {
  return path.split(process.platform === "win32" ? /[\\/]/ : "/");
}

type LinkCheck = (link: string) => void;
export function followLinks(path: string, check?: LinkCheck): string {
  const absolute = resolve(path);
  let current = parse(absolute).root;
  const pending = pathParts(absolute.slice(current.length));
  let followed = 0;
  while (pending.length > 0) {
    const part = pending.shift()!;
    if (part === "" || part === ".") continue;
    if (part === "..") {
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    if (!lstatSync(next, { throwIfNoEntry: false })?.isSymbolicLink()) {
      current = next;
      continue;
    }
    followed += 1;
    if (followed > MAX_LINKS_FOLLOWED)
      throw escape(path, "too many symlinks to follow");
    check?.(next);
    const target = readlinkSync(next);
    const root = isAbsolute(target) ? parse(target).root : "";
    if (root !== "") current = root;
    pending.unshift(...pathParts(target.slice(root.length)));
  }
  return current;
}

function intendedPath(path: string): string {
  let current = followLinks(path);
  const missing: string[] = [];
  while (!existsSync(current) && dirname(current) !== current) {
    missing.unshift(basename(current));
    current = dirname(current);
  }
  return join(realpath(current), ...missing);
}

export function pointsToSamePath(a: string, b: string): boolean {
  try {
    return intendedPath(a) === intendedPath(b);
  } catch {
    return false;
  }
}

/** Classify an entry without following its final link or opening its contents. */
export function entryKind(
  root: string,
  path: string,
  refuseLinks = false,
): "file" | "directory" | "link" | "missing" | "other" {
  try {
    const target = resolveIn(root, path, refuseLinks ? "refuse-all" : "keep");
    const info = lstatSync(target);
    if (info.isSymbolicLink()) return "link";
    if (info.isDirectory()) return "directory";
    return info.isFile() ? "file" : "other";
  } catch (error) {
    if (errorCode(error) === "ENOENT") return "missing";
    throw error;
  }
}

function checkedListing<T>(
  root: string,
  path: string,
  links: FinalLink,
  read: (target: string) => T,
): T {
  const target = resolveIn(root, path, links);
  const before = lstatSync(target, { bigint: true });
  if (!before.isDirectory())
    throw Object.assign(new Error(`ENOTDIR: not a directory, "${path}"`), {
      code: "ENOTDIR",
    });
  function verify() {
    const current = resolveIn(root, path, links);
    const after = lstatSync(current, { bigint: true, throwIfNoEntry: false });
    if (
      current !== target ||
      !after?.isDirectory() ||
      (before.ino !== 0n && after.ino !== 0n && !sameFile(before, after))
    )
      throw escape(path, "directory changed during listing");
  }
  try {
    return read(target);
  } finally {
    verify();
  }
}

export interface BoundedDirectoryEntries {
  readonly names: readonly string[];
  readonly truncated: boolean;
  readonly error?: string;
}

export function listBoundedEntries(
  root: string,
  path: string,
  limit: number,
): BoundedDirectoryEntries {
  const names: string[] = [];
  let truncated = false;
  let error: string | undefined;
  function read(target: string) {
    const opened = opendirSync(target);
    try {
      for (;;) {
        const item = opened.readSync();
        if (item === null) break;
        if (names.length === limit) {
          truncated = true;
          break;
        }
        names.push(item.name);
      }
    } finally {
      opened.closeSync();
    }
  }
  const code = (cause: unknown) => errorCode(cause) ?? "REFUSED";
  try {
    checkedListing(root, path, "refuse-all", (target) => {
      try {
        read(target);
      } catch (cause) {
        error = code(cause);
      }
    });
  } catch (cause) {
    return { names: [], truncated: false, error: code(cause) };
  }
  return {
    names: names.sort(),
    truncated,
    ...(error === undefined ? {} : { error }),
  };
}

/** Prune only empty parents of a deleted file, through the named containing folder. */
export function removeEmptyParents(
  root: string,
  path: string,
  folder: string,
): void {
  let parent = path.split("/").slice(0, -1).join("/");
  while (parent === folder || parent.startsWith(`${folder}/`)) {
    try {
      rmdirSync(resolveIn(root, parent, "refuse"));
    } catch (error) {
      if (errorCode(error) === "ENOTEMPTY" || errorCode(error) === "EEXIST")
        return;
      if (errorCode(error) !== "ENOENT")
        throw Object.assign(
          new Error(error instanceof Error ? error.message : String(error), {
            cause: error,
          }),
          { relativePath: parent },
        );
    }
    parent = parent.split("/").slice(0, -1).join("/");
  }
}

export function restoreClaim(
  path: string,
  target: string,
  claimed: string,
): void {
  try {
    publishExclusive(claimed, target);
  } catch (error) {
    let linked: boolean;
    try {
      linked = lstatSync(claimed).nlink > 1;
    } catch {
      linked = false;
    }
    throw new Error(
      linked
        ? `${path} was put back after a refused removal but could not be made durable; a copy is also kept at ${claimed}`
        : `${path} could not be put back after a refused removal; its content is kept at ${claimed}`,
      { cause: error },
    );
  }
  try {
    removeDurable(claimed);
  } catch {
    return;
  }
}

function restoreAfterRemoveFailure(
  path: string,
  target: string,
  claimed: string,
  failure: unknown,
): never {
  try {
    restoreClaim(path, target, claimed);
  } catch (restoreError) {
    if (!(failure instanceof Error) || failure instanceof ForgeFailure)
      throw new AggregateError(
        [failure, restoreError],
        failure instanceof Error ? failure.message : "Config removal failed",
        { cause: restoreError },
      );
    const cause: unknown = failure.cause;
    const attached: unknown =
      cause === undefined
        ? restoreError
        : new AggregateError([cause, restoreError], "Config removal causes");
    try {
      failure.cause = attached;
    } catch {
      throw new AggregateError([failure, restoreError], failure.message, {
        cause: restoreError,
      });
    }
    if (failure.cause !== attached) {
      throw new AggregateError([failure, restoreError], failure.message, {
        cause: restoreError,
      });
    }
  }
  throw failure;
}

function claimIntact(
  claimed: string,
  held: BigIntStats,
  expected: Uint8Array,
): boolean {
  const info = lstatSync(claimed, { bigint: true });
  return (
    info.isFile() &&
    (info.ino === 0n || held.ino === 0n || sameFile(info, held)) &&
    info.size === BigInt(expected.byteLength) &&
    Buffer.from(expected).equals(readFileSync(claimed))
  );
}

function holdsExpected(
  target: string,
  expected: Uint8Array,
): BigIntStats | undefined {
  if (!lstatSync(target).isFile()) return undefined;
  const fd = openSync(target, "r");
  let opened: BigIntStats;
  let matched: boolean;
  try {
    opened = fstatSync(fd, { bigint: true });
    matched =
      opened.isFile() &&
      opened.size === BigInt(expected.byteLength) &&
      Buffer.from(expected).equals(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
  const named = lstatSync(target, { bigint: true });
  return matched && named.isFile() && sameFile(named, opened)
    ? opened
    : undefined;
}

const targetChanged = (path: string) =>
  new ForgeFailure({
    code: "INPUT_CONFLICT",
    message: "Target file changed after planning.",
    observed: { path },
    retry: "never",
  });

function ensureDurableParents(
  root: string,
  path: string,
  linkMode: FinalLink,
): string {
  const missing: string[] = [];
  let cursor = dirname(resolveIn(root, path, linkMode));
  while (!existsSync(cursor)) {
    missing.push(cursor);
    const up = dirname(cursor);
    if (up === cursor) break;
    cursor = up;
  }
  for (let i = missing.length - 1; i >= 0; i -= 1) {
    const dir = missing[i];
    if (dir === undefined) continue;
    try {
      createPrivateDirectory(dir);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
  }
  return resolveIn(root, path, linkMode);
}

function assertExpected(
  root: string,
  path: string,
  linkMode: FinalLink,
  expected: Uint8Array,
): string {
  const target = resolveIn(root, path, linkMode);
  let matched: BigIntStats | undefined;
  try {
    matched = holdsExpected(target, expected);
  } catch (error) {
    if (errorCode(error) === "ENOENT") throw targetChanged(path);
    throw error;
  }
  if (matched === undefined) throw targetChanged(path);
  return target;
}

function assertParentUnchanged(
  root: string,
  path: string,
  linkMode: FinalLink,
  target: string,
  parentBefore: BigIntStats,
): void {
  if (resolveIn(root, path, linkMode) !== target) throw targetChanged(path);
  let parentAfter: BigIntStats;
  try {
    parentAfter = lstatSync(dirname(target), { bigint: true });
  } catch (error) {
    if (errorCode(error) === "ENOENT") throw targetChanged(path);
    throw error;
  }
  if (!parentAfter.isDirectory() || !sameFile(parentAfter, parentBefore))
    throw targetChanged(path);
}

export function writeDurableIfExpected(
  root: string,
  path: string,
  bytes: Uint8Array,
  expectedBefore: Uint8Array | undefined,
  options: { strict?: boolean; beforeCommit?: () => void } = {},
): void {
  const linkMode: FinalLink = options.strict ? "refuse-all" : "refuse";
  const target =
    expectedBefore === undefined
      ? ensureDurableParents(root, path, linkMode)
      : assertExpected(root, path, linkMode, expectedBefore);
  const parentBefore = lstatSync(dirname(target), { bigint: true });
  const temporary = join(dirname(target), `.${randomUUID()}.tmp`);
  let renamed = false;
  const fd = createPrivateFile(temporary, false);
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    options.beforeCommit?.();
    assertParentUnchanged(root, path, linkMode, target, parentBefore);
    if (expectedBefore === undefined) {
      try {
        publishExclusive(temporary, target);
      } catch (error) {
        if (errorCode(error) === "EEXIST") throw targetChanged(path);
        throw error;
      }
      return;
    }
    assertExpected(root, path, linkMode, expectedBefore);
    replaceDurable(temporary, target);
    renamed = true;
  } finally {
    if (!renamed) {
      try {
        removeDurable(temporary);
      } catch {
        rmSync(temporary, { force: true });
      }
    }
  }
}

export function nodeConfigFiles(
  root: string,
  options: {
    beforeOpen?: () => void;
    requireExistingRemove?: boolean;
    strict?: boolean;
  } = {},
): ConfigFiles {
  const files = nodeProjectFiles(root, options);
  return {
    read(
      path,
      maxBytes = path === ".forge/config.lock"
        ? MAX_LOCK_FILE_BYTES
        : MAX_CONFIG_FILE_BYTES,
    ) {
      try {
        return files.read(path, maxBytes);
      } catch (error) {
        if (errorCode(error) === "ENOENT") return undefined;
        throw error;
      }
    },
    write(path, bytes, ...expected) {
      const parent = dirname(resolveIn(root, path, "refuse"));
      mkdirSync(parent, { recursive: true });
      // re-resolve once the directories exist so a link planted meanwhile is still caught
      const target = resolveIn(root, path, "refuse");
      const temporary = join(
        dirname(target),
        `.${globalThis.crypto.randomUUID()}.tmp`,
      );
      try {
        writeFileSync(temporary, bytes, { flag: "wx" });
        if (expected.length && expected[0] === undefined) {
          try {
            linkSync(temporary, target);
          } catch (error) {
            if (errorCode(error) === "EEXIST") throw targetChanged(path);
            throw error;
          }
        } else {
          if (expected[0]) assertExpected(root, path, "refuse", expected[0]);
          renameSync(temporary, target);
        }
      } finally {
        rmSync(temporary, { force: true });
      }
    },
    remove(path, expected) {
      const target = resolveIn(
        root,
        path,
        options.strict ? "refuse-all" : "keep",
      );
      const claimed = join(
        dirname(target),
        `.${basename(target)}.${randomUUID()}.claim`,
      );
      let held: BigIntStats;
      try {
        const found = holdsExpected(target, expected);
        if (found === undefined) throw removeConflict(path);
        held = found;
        renameSync(target, claimed);
      } catch (error) {
        if (errorCode(error) === "ENOENT") {
          if (options.requireExistingRemove) throw removeConflict(path);
          return;
        }
        throw error;
      }
      try {
        if (!claimIntact(claimed, held, expected)) throw removeConflict(path);
        syncParentDirectory(claimed);
      } catch (error) {
        restoreAfterRemoveFailure(path, target, claimed, error);
      }
      try {
        removeDurable(claimed);
      } catch (error) {
        if (existsSync(claimed))
          restoreAfterRemoveFailure(path, target, claimed, error);
      }
    },
    list(dir, maxEntries) {
      function read(target: string) {
        if (maxEntries === undefined) return readdirSync(target).sort();
        const entries: string[] = [];
        const opened = opendirSync(target);
        try {
          for (let item = opened.readSync(); item; item = opened.readSync()) {
            if (entries.length >= maxEntries)
              throw new ForgeFailure({
                code: "LIMIT_EXCEEDED",
                message: "Directory entry limit exceeded",
                expected: { maxEntries },
                retry: "never",
              });
            entries.push(item.name);
          }
          return entries.sort();
        } finally {
          opened.closeSync();
        }
      }
      try {
        const links = options.strict ? "refuse-all" : "follow";
        return checkedListing(root, dir, links, read);
      } catch (error) {
        if (errorCode(error) === "ENOENT") return [];
        throw error;
      }
    },
    createExclusive(path, bytes) {
      mkdirSync(dirname(resolveIn(root, path, "refuse")), { recursive: true });
      const target = resolveIn(root, path, "refuse");
      // Write and sync a sibling file, then publish it with a link that fails if the target exists,
      // so a crash never leaves an empty, partial or unsynced file at the target.
      const temporary = join(
        dirname(target),
        `.${basename(target)}.${randomUUID()}.tmp`,
      );
      const fd = createPrivateFile(temporary, false);
      try {
        try {
          writeFileSync(fd, bytes);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        try {
          publishExclusiveVisible(temporary, target);
        } catch (error) {
          if (errorCode(error) === "EEXIST") return false;
          throw error;
        }
        return true;
      } finally {
        try {
          removeDurable(temporary);
        } catch {
          /* A leftover hidden temporary file must not turn a published create into a failure. */
        }
      }
    },
  };
}

export type PathRecord =
  | "missing"
  | "refused"
  | readonly [
      dev: bigint,
      ino: bigint,
      size: bigint,
      mtimeNs: bigint,
      mode: bigint,
      ctimeNs: bigint,
    ]
  | readonly [dev: bigint, ino: bigint, mode: bigint];

export function pathRecord(path: string, parent = false): PathRecord {
  try {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined) return "missing";
    if (stat.isSymbolicLink()) return "refused";
    return parent
      ? [stat.dev, stat.ino, stat.mode]
      : [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.mode, stat.ctimeNs];
  } catch (error) {
    const code = errorCode(error);
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "refused";
  }
}

export interface WrittenScaffold {
  readonly directory: string;
  readonly relativePath: string;
  readonly files: readonly string[];
  rollback(): void;
}

function normalizeTargetPath(
  root: string,
  targetPath: string,
): { readonly realRoot: string; readonly relativePath: string } {
  const outside = () =>
    refuse("INPUT_INVALID", "Target path must stay inside the project root");
  if (
    !targetPath ||
    targetPath.includes("\0") ||
    targetPath.split(/[\\/]/).includes("..")
  )
    outside();
  const realRoot = realpath(root);
  const rel = relative(realRoot, resolve(realRoot, targetPath));
  if (!rel || rel === "." || /^\.\.(?:[\\/]|$)/.test(rel) || isAbsolute(rel))
    outside();
  const parts = rel.split(sep);
  if (parts.some((p) => !p || p === "." || p === ".." || p.includes(":")))
    refuse("INPUT_INVALID", "Target path contains an invalid segment");
  return { realRoot, relativePath: parts.join("/") };
}

function safeResolve(realRoot: string, relativePath: string): string {
  try {
    return resolveIn(realRoot, relativePath, "refuse-all");
  } catch (error) {
    const code = errorCode(error);
    refuse(
      "INPUT_INVALID",
      error instanceof Error && !code
        ? error.message
        : `Cannot resolve target ${relativePath} (${code})`,
    );
  }
}

type CreatedEntry = { path: string; identity: BigIntStats };
function removeCreated(files: CreatedEntry[], dirs: CreatedEntry[]): void {
  for (const { path, identity } of [...dirs, ...files].reverse())
    attempt(() => {
      if (sameFile(identity, lstatSync(path, { bigint: true }))) {
        if (identity.isDirectory()) rmdirSync(path);
        else unlinkSync(path);
      }
    });
}

export function writeNewDirectoryFiles(
  root: string,
  targetPath: string,
  files: Readonly<Record<string, string>>,
): WrittenScaffold {
  const { realRoot, relativePath } = normalizeTargetPath(root, targetPath);
  const target = safeResolve(realRoot, relativePath);
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing !== undefined)
    refuse(
      existing.isSymbolicLink() ? "INPUT_INVALID" : "INPUT_CONFLICT",
      existing.isSymbolicLink()
        ? `Refusing symlinked target ${relativePath}`
        : `Target path already exists: ${relativePath}`,
    );
  const names = Object.keys(files);
  for (const name of names) {
    if (!name || name === "." || name === ".." || /[\\/:\0]/.test(name))
      refuse("INPUT_INVALID", `Invalid scaffold file name: ${name}`);
  }
  const missingParents: string[] = [];
  for (
    let cursor = dirname(target);
    cursor !== realRoot;
    cursor = dirname(cursor)
  ) {
    const info = lstatSync(cursor, { throwIfNoEntry: false });
    if (info !== undefined) {
      if (info.isSymbolicLink())
        refuse(
          "INPUT_INVALID",
          `Refusing symlinked parent for ${relativePath}`,
        );
      if (!info.isDirectory())
        refuse(
          "INPUT_CONFLICT",
          `Parent path is not a directory: ${relativePath}`,
        );
      break;
    }
    missingParents.push(cursor);
    if (dirname(cursor) === cursor) break;
  }
  const createdDirs: CreatedEntry[] = [];
  const createdFiles: CreatedEntry[] = [];
  try {
    for (const dir of missingParents.reverse()) {
      mkdirSync(dir, { mode: 0o755 });
      createdDirs.push({
        path: dir,
        identity: lstatSync(dir, { bigint: true }),
      });
      syncParentDirectory(dir);
    }
    if (safeResolve(realRoot, relativePath) !== target)
      refuse("INPUT_INVALID", `Refusing symlinked target ${relativePath}`);
    try {
      mkdirSync(target, { mode: 0o755 });
    } catch (error) {
      if (errorCode(error) === "EEXIST")
        refuse("INPUT_CONFLICT", `Target path already exists: ${relativePath}`);
      throw error;
    }
    createdDirs.push({
      path: target,
      identity: lstatSync(target, { bigint: true }),
    });
    syncParentDirectory(target);
    const created = lstatSync(target);
    if (created.isSymbolicLink() || !created.isDirectory())
      refuse("INPUT_INVALID", `Refusing non-directory target ${relativePath}`);
    for (const name of names) {
      const filePath = join(target, name);
      const fd = openSync(filePath, "wx", 0o644);
      try {
        createdFiles.push({
          path: filePath,
          identity: fstatSync(fd, { bigint: true }),
        });
        writeFileSync(fd, Buffer.from(files[name] ?? "", "utf8"));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      syncParentDirectory(filePath);
    }
  } catch (error) {
    removeCreated(createdFiles, createdDirs);
    const code = !(error instanceof ForgeFailure) && errorCode(error);
    if (code)
      refuse("INPUT_INVALID", `Cannot create target ${relativePath} (${code})`);
    throw error;
  }
  return {
    directory: target,
    relativePath,
    files: names,
    rollback: () => removeCreated(createdFiles, createdDirs),
  };
}

export const watchDirectory = (path: string, change: () => void): FSWatcher =>
  watch(path, { recursive: true }, change);

export const watchFolderName = (path: string, change: () => void): FSWatcher =>
  watch(dirname(path), (_, name) => {
    if (!name || name === basename(path)) change();
  });

export const folderGone = (path: string): boolean =>
  !lstatSync(path, { throwIfNoEntry: false })?.isDirectory();

const MAX_STAMP_ENTRIES = 512;
const MAX_STAMP_DEPTH = 16;

export function folderStamp(root: string): string | undefined {
  const hash = createHash("sha256");
  let count = 0;
  let overLimit = false;
  function visit(dir: string, rel: string, depth: number): boolean {
    if (depth > MAX_STAMP_DEPTH) {
      overLimit = true;
      return false;
    }
    const names: string[] = [];
    try {
      const open = opendirSync(dir);
      try {
        for (let item = open.readSync(); item; item = open.readSync()) {
          count += 1;
          if (count > MAX_STAMP_ENTRIES) {
            overLimit = true;
            return false;
          }
          names.push(item.name);
        }
      } finally {
        open.closeSync();
      }
    } catch {
      return false;
    }
    for (const name of names.sort()) {
      const full = join(dir, name);
      const childRel = rel === "" ? name : `${rel}/${name}`;
      let info: BigIntStats;
      try {
        info = lstatSync(full, { bigint: true });
      } catch {
        return false;
      }
      hash.update(
        `${childRel}\0${info.mode}\0${info.size}\0${info.mtimeNs}\0${info.ctimeNs}\0${info.ino}\0${info.dev}\n`,
      );
      if (info.isDirectory() && !visit(full, childRel, depth + 1)) return false;
    }
    return true;
  }
  const rootInfo = lstatSync(root, { bigint: true, throwIfNoEntry: false });
  if (!rootInfo?.isDirectory()) return undefined;
  hash.update(
    `\0${rootInfo.mode}\0${rootInfo.mtimeNs}\0${rootInfo.ctimeNs}\0${rootInfo.ino}\0${rootInfo.dev}\n`,
  );
  if (visit(root, "", 0)) return hash.digest("hex");
  return overLimit ? "over-limit" : undefined;
}

export const readFileChunks = (path: string): AsyncIterable<Buffer> =>
  createReadStream(path);
