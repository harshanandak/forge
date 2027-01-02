import { join, resolve } from "node:path";
import { inspect } from "../adapters/fs/durable-io.ts";

export type WatchFileInfo = NonNullable<ReturnType<typeof inspect>>;
export type WatchResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown };
export type WatchOptions = {
  readonly checkMs?: number;
  readonly fullReadMs?: number;
  readonly stat?: (path: string) => WatchFileInfo | undefined;
  readonly now?: () => number;
};
type ReaderFn = (root: string) => unknown;
type Entry = {
  readonly files: readonly string[];
  readonly read: ReaderFn;
  readonly listeners: Set<(result: WatchResult<unknown>) => void>;
  lastStamp?: string | undefined;
  lastFullAt?: number | undefined;
};
type Folder = {
  readonly readers: Map<ReaderFn, Entry>;
  readonly timer: ReturnType<typeof setInterval>;
};
export const NODE_FILES = ["mesh-node.json"] as const;
export const TOOL_FILES = ["mesh-node.json", "mesh-tools.json"] as const;
export const MESH_CHECK_MS = 100;
export const MESH_FULL_READ_MS = 1000;

const folderKey = (root: string) =>
  process.platform === "win32" ? resolve(root).toLowerCase() : resolve(root);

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

export type WatchFn = <T>(
  root: string | undefined,
  files: readonly string[],
  read: (root: string) => T,
  listener: (result: WatchResult<T>) => void,
) => () => void;
export type MeshWatcher = { watch: WatchFn; activeCount(): number };
export function createMeshWatcher(options: WatchOptions = {}): MeshWatcher {
  const checkMs = options.checkMs ?? MESH_CHECK_MS;
  const fullReadMs = options.fullReadMs ?? MESH_FULL_READ_MS;
  const stat = options.stat ?? inspect;
  const now = options.now ?? (() => performance.now());
  const folders = new Map<string | ReaderFn, Folder>();

  function stampFor(root: string, files: readonly string[]) {
    let stamp = entryStamp(root, stat);
    if (stamp === undefined) return undefined;
    for (const name of files) {
      const part = entryStamp(join(root, name), stat);
      if (part === undefined) return undefined;
      stamp += `|${part}`;
    }
    return stamp;
  }

  function runEntry(root: string | undefined, entry: Entry) {
    const at = now();
    const stamp = root === undefined ? undefined : stampFor(root, entry.files);
    if (
      stamp !== undefined &&
      entry.lastFullAt !== undefined &&
      entry.lastStamp === stamp &&
      at >= entry.lastFullAt &&
      at - entry.lastFullAt < fullReadMs
    )
      return;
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
      const readers = new Map<ReaderFn, Entry>();
      const timer = setInterval(() => {
        for (const entry of [...readers.values()])
          if (readers.get(entry.read) === entry) runEntry(root, entry);
      }, checkMs);
      timer.unref();
      folder = { readers, timer };
      folders.set(key, folder);
    }
    let entry = folder.readers.get(keyReader);
    if (!entry) {
      entry = { files, read: keyReader, listeners: new Set() };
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

  return { watch, activeCount: () => folders.size };
}

const sharedWatcher = createMeshWatcher();
export const watchMeshFolder: WatchFn = sharedWatcher.watch;
