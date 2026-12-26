import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { refuse } from "../../core/trust/index.ts";
import { attempt, errorCode, syncParentDirectory } from "./durable-io.ts";
import { realpath, resolveIn } from "./index.ts";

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
    refuse(
      "INPUT_INVALID",
      error instanceof Error ? error.message : String(error),
    );
  }
}

function removeCreated(
  files: readonly string[],
  dirs: readonly string[],
): void {
  for (const file of [...files].reverse()) attempt(() => unlinkSync(file));
  for (const dir of [...dirs].reverse()) attempt(() => rmdirSync(dir));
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
  const createdDirs: string[] = [];
  const createdFiles: string[] = [];
  try {
    for (const dir of missingParents.reverse()) {
      mkdirSync(dir, { mode: 0o755 });
      createdDirs.push(dir);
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
    createdDirs.push(target);
    syncParentDirectory(target);
    const created = lstatSync(target);
    if (created.isSymbolicLink() || !created.isDirectory())
      refuse("INPUT_INVALID", `Refusing non-directory target ${relativePath}`);
    for (const name of names) {
      const filePath = join(target, name);
      const fd = openSync(filePath, "wx", 0o644);
      createdFiles.push(filePath);
      try {
        writeFileSync(fd, Buffer.from(files[name] ?? "", "utf8"));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      syncParentDirectory(filePath);
    }
  } catch (error) {
    removeCreated(createdFiles, createdDirs);
    throw error;
  }
  return {
    directory: target,
    relativePath,
    files: names,
    rollback: () => removeCreated(createdFiles, createdDirs),
  };
}
