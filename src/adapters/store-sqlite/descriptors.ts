import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  statSync,
  type BigIntStats,
} from "node:fs";

type Entry = {
  fd?: number;
  refs: number;
  connections: number;
  deferred: number[];
};
const key = Symbol.for("@southbrick/forge/store-descriptors");
const owner = globalThis as typeof globalThis & {
  [key]?: {
    files: Map<string, Entry>;
    handles: Map<number, string>;
    paths: Map<string, Set<Set<string>>>;
  };
};
const { files, handles, paths } = (owner[key] ??= {
  files: new Map(),
  handles: new Map(),
  paths: new Map(),
});
const windows = process.platform === "win32";
const identity = (stat: BigIntStats) => `${stat.dev}:${stat.ino}`;
function entry(id: string): Entry {
  let file = files.get(id);
  if (!file) {
    file = { refs: 0, connections: 0, deferred: [] };
    files.set(id, file);
  }
  return file;
}
function drain(id: string, file: Entry) {
  if (file.connections || file.refs) return;
  files.delete(id);
  if (file.fd !== undefined) {
    handles.delete(file.fd);
    closeSync(file.fd);
  }
  for (const fd of file.deferred) closeSync(fd);
}
function retain(ids: Set<string>, id: string) {
  if (ids.has(id)) return;
  ids.add(id);
  entry(id).connections++;
}
export function trackConnection<T extends { close(strict?: boolean): void }>(
  path: string,
  open: () => T,
): T {
  if (windows || path === ":memory:") return open();
  const before = statSync(path, { bigint: true });
  const db = open();
  const ids = new Set<string>();
  retain(ids, identity(before));
  const active = paths.get(path) ?? new Set<Set<string>>();
  paths.set(path, active);
  active.add(ids);
  const close = db.close.bind(db);
  db.close = () => {
    close(true);
    if (!active.delete(ids)) return;
    if (!active.size) paths.delete(path);
    for (const id of ids) {
      const file = entry(id);
      file.connections--;
      drain(id, file);
    }
  };
  try {
    const after = identity(statSync(path, { bigint: true }));
    retain(ids, after);
    if (after !== identity(before))
      throw new Error("Store identity changed while opening; reopen required");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
export function acquireFile(path: string, flags: string | number = "r") {
  if (windows) return openSync(path, flags);
  const noFollow =
    typeof flags === "number" && (flags & constants.O_NOFOLLOW) !== 0;
  const stat = (noFollow ? lstatSync : statSync)(path, { bigint: true });
  if (noFollow && stat.isSymbolicLink())
    throw new Error("Store symbolic link refused");
  const id = identity(stat);
  const existing = files.get(id);
  if (existing?.fd !== undefined) {
    existing.refs++;
    return existing.fd;
  }
  const fd = openSync(
    path,
    noFollow
      ? constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      : "r",
  );
  const actual = identity(fstatSync(fd, { bigint: true }));
  const file = entry(actual);
  if (actual !== id) {
    file.deferred.push(fd);
    drain(actual, file);
    throw new Error("Store identity changed while opening; reopen required");
  }
  const base = path.replace(/-(wal|shm|journal)$/, "");
  if (base !== path) for (const ids of paths.get(base) ?? []) retain(ids, id);
  file.fd = fd;
  file.refs++;
  handles.set(fd, id);
  return fd;
}
export function releaseFile(fd: number) {
  if (windows) return closeSync(fd);
  const id = handles.get(fd);
  if (id === undefined) {
    const file = files.get(identity(fstatSync(fd, { bigint: true })));
    if (file?.connections) file.deferred.push(fd);
    else closeSync(fd);
    return;
  }
  const file = entry(id);
  file.refs--;
  drain(id, file);
}
