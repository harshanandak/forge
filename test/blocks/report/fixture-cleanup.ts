import { readdirSync, renameSync, rmSync } from "node:fs";
import { join, relative } from "node:path";

export interface CleanupChild {
  readonly name: string;
  readonly directory: boolean;
}

export interface CleanupFs {
  remove(root: string): void;
  list(directory: string): readonly CleanupChild[];
  rename(from: string, to: string): void;
}

export const nodeCleanupFs: CleanupFs = {
  remove: (root) => rmSync(root, { recursive: true, force: true }),
  list: (directory) =>
    readdirSync(directory, { withFileTypes: true }).map((entry) => ({
      name: entry.name,
      directory: entry.isDirectory(),
    })),
  rename: renameSync,
};

export const LISTING_DEPTH = 3;
export const LISTING_LIMIT = 50;

const LOCK_CODES: ReadonlySet<string> = new Set(["EBUSY", "EPERM"]);

interface Entry {
  readonly path: string;
  readonly directory: boolean;
}

function codeOf(error: unknown): string {
  if (!(error instanceof Error)) return "unknown";
  const code = "code" in error ? error.code : undefined;
  return typeof code === "string" ? code : "unknown";
}

function remainingEntries(
  root: string,
  fs: CleanupFs,
): { entries: Entry[]; more: number; unreadable: string[] } {
  const entries: Entry[] = [];
  const unreadable: string[] = [];
  let more = 0;
  const walk = (directory: string, depth: number): void => {
    if (depth > LISTING_DEPTH) return;
    let children: readonly CleanupChild[];
    try {
      children = fs.list(directory);
    } catch (error) {
      unreadable.push(
        `${relative(root, directory) || "."}: list failed (${codeOf(error)})`,
      );
      return;
    }
    for (const child of children) {
      if (entries.length >= LISTING_LIMIT) {
        more += 1;
        continue;
      }
      const path = join(directory, child.name);
      entries.push({ path, directory: child.directory });
      if (child.directory) walk(path, depth + 1);
    }
  };
  walk(root, 1);
  return { entries, more, unreadable };
}

function lockState(entry: Entry, root: string, fs: CleanupFs): string {
  const probe = `${entry.path}.lock-probe`;
  try {
    fs.rename(entry.path, probe);
  } catch (error) {
    return `rename to probe failed (${codeOf(error)})`;
  }
  try {
    fs.rename(probe, entry.path);
  } catch (error) {
    return `renamed to probe, rename back failed (${codeOf(error)}), left at ${relative(root, probe)}`;
  }
  return "rename probe ok";
}

export function lockedEntriesListing(root: string, fs: CleanupFs): string {
  const { entries, more, unreadable } = remainingEntries(root, fs);
  const lines = entries.map(
    (entry) =>
      `- ${relative(root, entry.path)} (${entry.directory ? "directory" : "file"}): ${lockState(entry, root, fs)}`,
  );
  if (more > 0) lines.push(`+${more} more not listed`);
  lines.push(...unreadable.map((note) => `- unreadable ${note}`));
  return [
    `Packed fixture cleanup left ${entries.length + more} entries (depth ${LISTING_DEPTH}, up to ${LISTING_LIMIT} listed, relative to the fixture root):`,
    ...lines,
  ].join("\n");
}

export function removeFixtureRoot(
  root: string,
  fs: CleanupFs = nodeCleanupFs,
): void {
  try {
    fs.remove(root);
  } catch (error) {
    if (!(error instanceof Error) || !LOCK_CODES.has(codeOf(error)))
      throw error;
    const failure = error;
    const original = failure.message;
    failure.message = `${original}\n${lockedEntriesListing(root, fs)}`;
    if (failure.stack !== undefined)
      failure.stack = failure.stack.replace(original, () => failure.message);
    throw failure;
  }
}
