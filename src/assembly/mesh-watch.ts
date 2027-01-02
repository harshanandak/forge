import { join, resolve } from "node:path";
import { inspect } from "../adapters/fs/durable-io.ts";

export type WatchFileInfo = Pick<
  NonNullable<ReturnType<typeof inspect>>,
  | "dev"
  | "ino"
  | "mode"
  | "uid"
  | "gid"
  | "nlink"
  | "size"
  | "mtimeNs"
  | "ctimeNs"
  | "birthtimeNs"
  | "isFile"
  | "isSymbolicLink"
>;
export type WatchResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown };
export type WatchOptions = {
  readonly checkMs?: number;
  readonly fullReadMs?: number;
  readonly stat?: (path: string) => WatchFileInfo | undefined;
  readonly now?: () => number;
};
export type MeshWatcher = {
  watch<T>(
    root: string | undefined,
    files: readonly string[],
    read: (root: string) => T,
    listener: (result: WatchResult<T>) => void,
  ): () => void;
  activeCount(): number;
};

export const NODE_FILES: readonly string[] = ["mesh-node.json"];
export const TOOL_FILES: readonly string[] = [
  "mesh-node.json",
  "mesh-tools.json",
];
export const MESH_CHECK_MS = 100;
export const MESH_FULL_READ_MS = 1000;

type ReaderFn = (root: string) => unknown;
type ReaderEntry = {
  readonly files: readonly string[];
  readonly read: ReaderFn;
  readonly listeners: Set<(result: WatchResult<unknown>) => void>;
  lastStamp: string | undefined;
  lastFullAt: number | undefined;
};
type FolderEntry = {
  readonly readers: Map<ReaderFn, ReaderEntry>;
  readonly timer: ReturnType<typeof setInterval>;
};

function folderKey(root: string): string {
  const full = resolve(root);
  return process.platform === "win32" ? full.toLowerCase() : full;
}

function entryStamp(
  path: string,
  stat: (path: string) => WatchFileInfo | undefined,
): string | undefined {
  let info: WatchFileInfo | undefined;
  try {
    info = stat(path);
  } catch {
    return undefined;
  }
  if (!info) return "missing";
  if (info.ino === 0n) return undefined;
  return `${info.dev}:${info.ino}:${info.mode}:${info.uid}:${info.gid}:${info.nlink}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.birthtimeNs}:${info.isFile()}:${info.isSymbolicLink()}`;
}

function folderStamp(
  root: string,
  files: readonly string[],
  stat: (path: string) => WatchFileInfo | undefined,
): string | undefined {
  const rootPart = entryStamp(root, stat);
  if (rootPart === undefined) return undefined;
  const parts = [rootPart];
  for (const name of files) {
    const part = entryStamp(join(root, name), stat);
    if (part === undefined) return undefined;
    parts.push(part);
  }
  return parts.join("|");
}

export function createMeshWatcher(options: WatchOptions = {}): MeshWatcher {
  const checkMs = options.checkMs ?? MESH_CHECK_MS;
  const fullReadMs = options.fullReadMs ?? MESH_FULL_READ_MS;
  const stat = options.stat ?? inspect;
  const now = options.now ?? (() => performance.now());
  const folders = new Map<string | ReaderFn, FolderEntry>();

  function runEntry(root: string | undefined, entry: ReaderEntry) {
    const at = now();
    let stamp: string | undefined;
    if (root !== undefined) {
      stamp = folderStamp(root, entry.files, stat);
      if (
        stamp !== undefined &&
        entry.lastFullAt !== undefined &&
        entry.lastStamp === stamp &&
        at - entry.lastFullAt < fullReadMs
      )
        return;
    }
    let result: WatchResult<unknown>;
    try {
      result = { ok: true, value: entry.read(root ?? "") };
      entry.lastStamp = stamp;
      entry.lastFullAt = at;
    } catch (error) {
      entry.lastStamp = undefined;
      entry.lastFullAt = undefined;
      result = { ok: false, error };
    }
    for (const listener of [...entry.listeners])
      if (entry.listeners.has(listener)) listener(result);
  }

  function watch<T>(
    root: string | undefined,
    files: readonly string[],
    read: (root: string) => T,
    listener: (result: WatchResult<T>) => void,
  ): () => void {
    const keyReader = read as ReaderFn;
    const key: string | ReaderFn =
      root === undefined ? keyReader : folderKey(root);
    let folder = folders.get(key);
    if (!folder) {
      const readers = new Map<ReaderFn, ReaderEntry>();
      const timer = setInterval(() => {
        for (const entry of [...readers.values()])
          if (readers.has(entry.read)) runEntry(root, entry);
      }, checkMs);
      timer.unref();
      folder = { readers, timer };
      folders.set(key, folder);
    }
    let entry = folder.readers.get(keyReader);
    if (!entry) {
      entry = {
        files,
        read: keyReader,
        listeners: new Set(),
        lastStamp: undefined,
        lastFullAt: undefined,
      };
      folder.readers.set(keyReader, entry);
    }
    const wrapped = listener as (result: WatchResult<unknown>) => void;
    entry.listeners.add(wrapped);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      entry.listeners.delete(wrapped);
      if (entry.listeners.size > 0) return;
      folder.readers.delete(keyReader);
      if (folder.readers.size > 0) return;
      clearInterval(folder.timer);
      folders.delete(key);
    };
  }

  return {
    watch,
    activeCount: () => folders.size,
  };
}

const sharedWatcher = createMeshWatcher();

export function watchMeshFolder<T>(
  root: string | undefined,
  files: readonly string[],
  read: (root: string) => T,
  listener: (result: WatchResult<T>) => void,
): () => void {
  return sharedWatcher.watch(root, files, read, listener);
}
