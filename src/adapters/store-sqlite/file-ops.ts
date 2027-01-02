import { sameEntry } from "../../contract/file-identity.ts";
import {
  lstatSync,
  type BigIntStats,
  chmodSync,
  constants,
  closeSync,
  fsyncSync,
  fstatSync,
  linkSync,
  lstatSync as inspectAuthorityPath,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import type { PrivateFileGuard } from "./private-files.ts";

export const deviceDirectoryFs: {
  readlink?(path: string): string;
  stat(
    path: string,
  ):
    | Pick<BigIntStats, "dev" | "ino" | "isDirectory" | "isSymbolicLink">
    | undefined;
  mkdir(path: string, options: { mode: number }): unknown;
} = {
  stat: (path) => lstatSync(path, { bigint: true, throwIfNoEntry: false }),
  mkdir: mkdirSync,
  readlink: readlinkSync,
};

export interface DirectorySyncPort {
  readonly security?: PrivateFileGuard;
  readonly platform: string;
  openSync(path: string, flags: "r"): number;
  fsyncSync(fd: number): void;
  closeSync(fd: number): void;
  renameSync?(from: string, to: string): void;
}

export interface DirectoryCreatePort extends DirectorySyncPort {
  statSync(path: string): { isDirectory(): boolean };
  mkdirSync(path: string, options: { mode: number }): void;
}

const nodeFs: DirectoryCreatePort = {
  platform: process.platform,
  openSync,
  fsyncSync,
  closeSync,
  renameSync,
  statSync,
  mkdirSync,
};

export function securedFileOps(
  security: PrivateFileGuard,
  fs: DirectorySyncPort = nodeFs,
): DirectorySyncPort & { renameSync(from: string, to: string): void } {
  return {
    ...fs,
    security,
    renameSync: (from, to) =>
      fs.renameSync ? fs.renameSync(from, to) : renameSync(from, to),
  };
}

export function syncParentDirectory(
  path: string,
  fs: DirectorySyncPort = nodeFs,
): void {
  if (fs.platform === "win32") return;
  const fd = fs.openSync(dirname(path), "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Sync every path entry on each attempt, including entries left by a failed sync. */
export function ensurePrivateDirectory(
  path: string,
  fs: DirectoryCreatePort = nodeFs,
): void {
  const directories: string[] = [];
  let current = resolve(path);
  while (dirname(current) !== current) {
    directories.push(current);
    current = dirname(current);
  }
  for (const directory of directories.reverse()) {
    try {
      if (!fs.statSync(directory).isDirectory())
        throw new Error(`State directory is not a directory: ${directory}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      try {
        fs.mkdirSync(directory, { mode: 0o700 });
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== "EEXIST" ||
          !fs.statSync(directory).isDirectory()
        )
          throw error;
      }
    }
    syncParentDirectory(directory, fs);
  }
}

export function reservePrivateFile(path: string): void {
  releaseFile(createPrivateFile(path, "wx"));
}

export function createPrivateFile(
  path: string,
  flags: "wx" | "wx+",
  fs?: DirectorySyncPort,
): number {
  fs?.security?.directory(dirname(path));
  const fd = openSync(path, flags, 0o600);
  try {
    fs?.security?.file(path);
    syncParentDirectory(path, fs);
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  return fd;
}

export function isEmptyFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory() && readdirSync(path).length === 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

export function writePrivateFolder(
  path: string,
  files: Readonly<Record<string, Uint8Array>>,
  security?: PrivateFileGuard,
): void {
  const ops = security ? { ...nodeFs, security } : nodeFs;
  ensurePrivateDirectory(path, ops);
  const created: string[] = [];
  try {
    for (const [name, data] of Object.entries(files)) {
      const file = join(path, name);
      const fd = createPrivateFile(file, "wx", ops);
      created.push(file);
      try {
        writeFileSync(fd, data);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
  } catch (error) {
    for (const file of created) removeDurable(file, { force: true }, ops);
    throw error;
  }
}
export function openStoreFile(
  path: string,
  readOnly: boolean,
  fs?: DirectorySyncPort,
  noFollow = false,
  create = true,
): number {
  const flags =
    noFollow && constants.O_NOFOLLOW
      ? (readOnly ? constants.O_RDONLY : constants.O_RDWR) |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK
      : readOnly
        ? "r"
        : "r+";
  if (readOnly) {
    fs?.security?.file(path);
    return acquireFile(path, flags);
  }
  fs?.security?.directory(dirname(path));
  try {
    fs?.security?.file(path);
    return acquireFile(path, flags);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !create)
      throw error;
  }
  try {
    return createPrivateFile(path, "wx", fs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return acquireFile(path, flags);
  }
}

export function writePrivateFile(
  path: string,
  data: Uint8Array,
  fs?: DirectorySyncPort,
): void {
  const fd = createPrivateFile(path, "wx", fs);
  try {
    writeFileSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

export function storeFileRevision(
  fd: number,
  cache?: { scratch?: Buffer },
): string | undefined {
  const counter = Buffer.alloc(4),
    mode = Buffer.alloc(2);
  const count = readSync(fd, counter, 0, 4, 24);
  const modeCount = readSync(fd, mode, 0, 2, 18);
  const wal = modeCount === 2 && mode[0] === 2 && mode[1] === 2;
  if (!wal && count === 4 && modeCount === 2) return counter.toString("hex");
  const before = fstatSync(fd, { bigint: true }),
    size = Number(before.size);
  if (
    !before.isFile() ||
    (count !== 4 && before.size >= 28n) ||
    (modeCount !== 2 && before.size >= 20n) ||
    (wal && !Number.isSafeInteger(size))
  )
    return;
  if (!wal) return counter.subarray(0, count).toString("hex");
  const hash = createHash("sha256"),
    buf = ((cache ?? {}).scratch ??= Buffer.allocUnsafe(256 * 1024));
  for (let at = 0, n: number; at < size; at += n) {
    n = readSync(fd, buf, 0, Math.min(size - at, buf.length), at);
    if (n <= 0) return;
    hash.update(buf.subarray(0, n));
  }
  const after = fstatSync(fd, { bigint: true });
  if (after.size !== before.size || after.mtimeNs !== before.mtimeNs) return;
  return `${counter.subarray(0, count).toString("hex")}:${hash.digest("hex")}`;
}

export function readRawStore(path: string, copy?: string): string {
  if (copy !== undefined) {
    copyPrivateFile(path, copy);
    return "";
  }
  const fd = openStoreFile(path, true, undefined, true, false);
  try {
    const { dev, ino } = fstatSync(fd, { bigint: true });
    const r = storeFileRevision(fd);
    return r === undefined ? `changed-${randomUUID()}` : `${dev}:${ino}:${r}`;
  } finally {
    releaseFile(fd);
  }
}

/** SQLite must create VACUUM output itself; its containing directory is private until this adopts it. */
export function adoptPrivateFile(path: string, fs?: DirectorySyncPort): void {
  fs?.security?.file(path);
  if (process.platform !== "win32") chmodSync(path, 0o600);
  syncParentDirectory(path, fs);
}

const COPY_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

const regularSingleLink = (stat: BigIntStats): boolean =>
  stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n;

function copyBytes(source: number, target: number, exact?: number): boolean {
  const buffer = Buffer.alloc(65536);
  let offset = 0;
  for (; exact === undefined || offset <= exact;) {
    const take =
      exact === undefined
        ? buffer.length
        : Math.min(buffer.length, exact - offset + 1);
    const count = readSync(source, buffer, 0, take, offset);
    if (count === 0) break;
    if (exact !== undefined && offset + count > exact) return false;
    for (let written = 0; written < count;) {
      const step = writeSync(target, buffer, written, count - written);
      if (step <= 0) throw new Error("Store copy made no progress");
      written += step;
    }
    offset += count;
  }
  return exact === undefined || offset === exact;
}

export function copyPrivateFile(
  from: string,
  to: string,
  fs?: DirectorySyncPort,
): void {
  const source = acquireFile(from, "r");
  try {
    const target = createPrivateFile(to, "wx", fs);
    try {
      copyBytes(source, target);
    } finally {
      closeSync(target);
    }
  } finally {
    releaseFile(source);
  }
}

export function copyRegularFileExact(
  from: string,
  to: string,
  expectedBytes: number,
): "ok" | "missing" | "hostile" | "size" {
  const leaf = lstatSync(from, { bigint: true, throwIfNoEntry: false });
  if (!leaf) return "missing";
  if (!regularSingleLink(leaf)) return "hostile";
  if (leaf.size !== BigInt(expectedBytes)) return "size";
  let source: number;
  try {
    source = openSync(from, COPY_FLAGS);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? "missing"
      : "hostile";
  }
  try {
    const opened = fstatSync(source, { bigint: true });
    if (!regularSingleLink(opened) || !sameEntry(opened, leaf))
      return "hostile";
    if (opened.size !== BigInt(expectedBytes)) return "size";
    const target = createPrivateFile(to, "wx");
    try {
      return copyBytes(source, target, expectedBytes) ? "ok" : "size";
    } finally {
      closeSync(target);
    }
  } finally {
    closeSync(source);
  }
}

export function renameDurable(
  from: string,
  to: string,
  fs: DirectorySyncPort = nodeFs,
): void {
  (fs.renameSync ?? renameSync)(from, to);
  syncParentDirectory(to, fs);
  if (dirname(from) !== dirname(to)) syncParentDirectory(from, fs);
}

/** Publish a completed file without replacing a competing creator's destination. */
export function linkDurable(
  from: string,
  to: string,
  fs?: DirectorySyncPort,
  onSyncFailure?: () => void,
): void {
  linkSync(from, to);
  syncAfterChange(to, fs, onSyncFailure);
}

function syncAfterChange(
  path: string,
  fs?: DirectorySyncPort,
  onSyncFailure?: () => void,
): void {
  try {
    syncParentDirectory(path, fs);
  } catch (error) {
    if (!onSyncFailure) throw error;
    onSyncFailure();
  }
}

export function removeDurable(
  path: string,
  options?: { recursive?: boolean; force?: boolean },
  fs?: DirectorySyncPort,
  primary?: unknown,
  onSyncFailure?: () => void,
): void {
  try {
    rmSync(path, options);
    syncAfterChange(path, fs, onSyncFailure);
  } catch (error) {
    if (!(primary instanceof Error)) throw error;
    Object.defineProperty(primary, "cause", {
      value: error,
      configurable: true,
    });
  }
}

export function removeEmptyDirectory(
  path: string,
  fs: DirectorySyncPort = nodeFs,
): void {
  rmdirSync(path);
  syncParentDirectory(path, fs);
}

export function readFileBytes(path: string): Buffer {
  return readFileSync(path);
}

export function canonicalPath(path: string): string {
  return realpathSync.native(resolve(path));
}

export function directoryEntries(path: string): string[] {
  return readdirSync(path);
}

export function pathIsDirectory(path: string): boolean {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  return entry?.isDirectory() ?? false;
}

export function pathExists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

export function makePrivateTempDirectory(
  prefix: string,
  fs?: DirectorySyncPort,
): string {
  const path = `${prefix}${randomUUID()}`;
  mkdirSync(path, { mode: 0o700 });
  try {
    fs?.security?.directory(path, true);
    syncParentDirectory(path, fs);
    return path;
  } catch (error) {
    removeDurable(path, { recursive: true, force: true }, fs, error);
    throw error;
  }
}

const IGNORE_FILE = ".gitignore";

export function ensureIgnoredDirectory(
  path: string,
  fs?: DirectorySyncPort,
): void {
  const created = !pathExists(path);
  if (created) mkdirSync(path, { mode: 0o700 });
  if (!pathIsDirectory(path))
    throw new Error("Ignored directory is not a plain directory");
  fs?.security?.directory(path, created);
  if (created) syncParentDirectory(path, fs);
  const ignore = join(path, IGNORE_FILE);
  if (!pathExists(ignore)) {
    const staging = makePrivateTempDirectory(join(path, ".ignore-"), fs);
    let failed: unknown;
    try {
      const files = { [IGNORE_FILE]: Buffer.from("*\n") };
      writePrivateFolder(staging, files, fs?.security);
      linkDurable(join(staging, IGNORE_FILE), ignore, fs);
    } catch (error) {
      failed = error;
      throw error;
    } finally {
      removeDurable(staging, { recursive: true, force: true }, fs, failed);
    }
  }
  const rules = lstatSync(ignore).isFile()
    ? readFileSync(ignore, "utf8").split(/\r?\n/)
    : [];
  if (!rules.includes("*") || rules.some((rule) => rule.startsWith("!")))
    throw new Error("Ignored directory does not ignore everything in it");
}

const INSPECT_LEFTOVER_NAME =
  /^\.forge-inspect-(?:([1-9]\d*)-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INSPECT_LEFTOVER_FILES = new Set([
  "state.sqlite",
  "state.sqlite-journal",
  "state.sqlite-wal",
  "state.sqlite-shm",
]);
const PID_LEFTOVER_AGE_NS = 3_600_000_000_000n;
const LEGACY_LEFTOVER_AGE_NS = 86_400_000_000_000n;
const cleanedInspectRoots = new Set<string>();

function isDeadProcess(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

export function onlyOwnerCanReplaceEntries(root: string, uid: bigint): boolean {
  for (let path = root; ; path = dirname(path)) {
    const info = lstatSync(path, { bigint: true });
    if (!info.isDirectory() || (info.uid !== uid && info.uid !== 0n))
      return false;
    if ((info.mode & 0o022n) !== 0n && (info.mode & 0o1000n) === 0n)
      return false;
    if (dirname(path) === path) return true;
  }
}

export function cleanupInspectLeftovers(tempDir: string): void {
  const requested = resolve(tempDir);
  if (cleanedInspectRoots.has(requested)) return;
  cleanedInspectRoots.add(requested);
  const uid = process.geteuid ? BigInt(process.geteuid()) : undefined;
  const now = BigInt(Date.now()) * 1_000_000n;
  const ownedDir = (path: string) => {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isDirectory() || stat.isSymbolicLink()) return;
    if (uid === undefined) return stat;
    return stat.uid === uid && (stat.mode & 0o022n) === 0n ? stat : undefined;
  };
  const sweep = (candidate: string, pid?: number): void => {
    const stat = ownedDir(candidate);
    if (!stat || (pid !== undefined && !isDeadProcess(pid))) return;
    let newest = stat.mtimeNs;
    const files: string[] = [];
    for (const name of readdirSync(candidate)) {
      if (!INSPECT_LEFTOVER_FILES.has(name)) return;
      const file = join(candidate, name);
      const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (!info?.isFile() || info.isSymbolicLink() || info.nlink !== 1n) return;
      if (uid !== undefined && info.uid !== uid) return;
      if (info.mtimeNs > newest) newest = info.mtimeNs;
      files.push(file);
    }
    const age =
      pid === undefined ? LEGACY_LEFTOVER_AGE_NS : PID_LEFTOVER_AGE_NS;
    if (now - newest <= age) return;
    const after = ownedDir(candidate);
    if (!after || after.dev !== stat.dev || after.ino !== stat.ino) return;
    if (after.mtimeNs !== stat.mtimeNs) return;
    for (const file of files) unlinkSync(file);
    rmdirSync(candidate);
  };
  let root: string;
  let entries: string[];
  try {
    root = canonicalPath(requested);
    if (uid !== undefined && !onlyOwnerCanReplaceEntries(root, uid)) return;
    entries = readdirSync(root);
  } catch {
    return;
  }
  for (const entry of entries) {
    const match = INSPECT_LEFTOVER_NAME.exec(entry);
    if (!match) continue;
    try {
      sweep(join(root, entry), match[1] ? Number(match[1]) : undefined);
    } catch {
      continue;
    }
  }
}

export interface AuthorityPin {
  matches(identity: string): boolean;
  close(): void;
}

interface AuthorityFile {
  path: string;
  key: string;
  probePath: string;
  identity(): string | undefined;
  create(): void;
  pin(): AuthorityPin;
}

function fileIdentity(file: { dev: bigint; ino: bigint }): string {
  return `${file.dev}:${file.ino}`;
}

export function authorityFile(
  root: string,
  name: ".forge/authority.lock" | "trust.sqlite.lock" | "records.sqlite.lock",
): AuthorityFile {
  const sharedRoot = realpathSync.native(root);
  const directory = dirname(join(sharedRoot, name));
  const locate = () => {
    let parent: string;
    try {
      parent = realpathSync.native(directory);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "ENOENT" ||
        inspectAuthorityPath(directory, { throwIfNoEntry: false })
      )
        throw error;
      parent = directory;
    }
    const offset = relative(sharedRoot, parent);
    if (isAbsolute(offset) || offset === ".." || offset.startsWith(".." + sep))
      throw new Error("Authority directory leaves the shared checkout");
    return join(parent, basename(name));
  };
  const path = locate();
  const identity = () => {
    const file = inspectAuthorityPath(path, {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (!file) return;
    if (!file.isFile() || file.nlink !== 1n || file.size !== 0n)
      throw new Error("Invalid authority lock file");
    return fileIdentity(file);
  };
  return {
    path,
    key: join(sharedRoot, name),
    probePath: inspectAuthorityPath(dirname(path), { throwIfNoEntry: false })
      ? dirname(path)
      : sharedRoot,
    identity,
    create() {
      if (locate() !== path)
        throw new Error("Authority directory changed before lock creation");
      releaseFile(createPrivateFile(path, "wx"));
    },
    pin() {
      const fd = openStoreFile(path, true, undefined, true, false);
      return {
        matches(expected) {
          try {
            return (
              locate() === path &&
              identity() === expected &&
              fileIdentity(fstatSync(fd, { bigint: true })) === expected
            );
          } catch {
            return false;
          }
        },
        close: () => releaseFile(fd),
      };
    },
  };
}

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
  retain(ids, fileIdentity(before));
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
    const after = fileIdentity(statSync(path, { bigint: true }));
    retain(ids, after);
    if (after !== fileIdentity(before))
      throw new Error("Store identity changed while opening; reopen required");
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      const sidecar = statSync(path + suffix, {
        bigint: true,
        throwIfNoEntry: false,
      });
      if (sidecar && files.has(fileIdentity(sidecar)))
        retain(ids, fileIdentity(sidecar));
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
export function acquireFile(
  path: string,
  flags: string | number = "r",
): number {
  if (windows) return openSync(path, flags);
  const noFollow =
    typeof flags === "number" && (flags & constants.O_NOFOLLOW) !== 0;
  const stat = (noFollow ? lstatSync : statSync)(path, { bigint: true });
  if (noFollow && stat.isSymbolicLink())
    throw new Error("Store symbolic link refused");
  const id = fileIdentity(stat);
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
  const actual = fileIdentity(fstatSync(fd, { bigint: true }));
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
export function releaseFile(fd: number): void {
  if (windows) return closeSync(fd);
  const id = handles.get(fd);
  if (id === undefined) {
    const file = files.get(fileIdentity(fstatSync(fd, { bigint: true })));
    if (file?.connections) file.deferred.push(fd);
    else closeSync(fd);
    return;
  }
  const file = entry(id);
  file.refs--;
  drain(id, file);
}

function owned(entry: BigIntStats): boolean {
  const uid = process.getuid?.();
  return (
    entry.isFile() &&
    entry.nlink === 1n &&
    (uid === undefined || entry.uid === BigInt(uid))
  );
}

function fresh(entry: BigIntStats): boolean {
  const age = Date.now() - Number(entry.mtimeMs);
  return age >= 0 && age < 5000;
}

export function waiting(signal: string): boolean {
  try {
    const entry = lstatSync(signal, { bigint: true, throwIfNoEntry: false });
    return !!entry && owned(entry) && fresh(entry);
  } catch {
    return false;
  }
}

function removeMarker(signal: string, held: BigIntStats): boolean {
  const current = lstatSync(signal, { bigint: true, throwIfNoEntry: false });
  if (
    !current ||
    !owned(current) ||
    current.ctimeNs !== held.ctimeNs ||
    !sameEntry(current, held)
  )
    return false;
  unlinkSync(signal);
  return true;
}

function releaseMarker(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    return;
  }
}

export function announceWait(
  signal: string,
  beforeReplace?: () => void,
): () => void {
  try {
    const stale = lstatSync(signal, { bigint: true, throwIfNoEntry: false });
    if (stale) {
      if (!owned(stale) || fresh(stale)) return () => {};
      beforeReplace?.();
      if (!removeMarker(signal, stale)) return () => {};
    }
    const fd = openSync(signal, "wx", 0o600);
    try {
      const held = fstatSync(fd, { bigint: true });
      return () => {
        try {
          removeMarker(signal, held);
        } catch {
          return;
        } finally {
          releaseMarker(fd);
        }
      };
    } catch (error) {
      releaseMarker(fd);
      throw error;
    }
  } catch {
    return () => {};
  }
}
