import { envValue } from "../../contract/env-value.ts";
import {
  storeTimeout,
  recordContention,
  storeRoot,
  storeEnvironment,
  storeTemp,
} from "./caller.ts";
import {
  prepareWindowsDevicePath,
  UnsafeDeviceAncestor,
} from "./windows-device-path.ts";
import {
  readdirSync,
  realpathSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readSync,
  openSync,
  closeSync,
  fsyncSync,
  existsSync,
  statSync,
  fstatSync,
  fchmodSync,
  constants,
  type BigIntStats,
  type Stats,
} from "node:fs";
import { pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import {
  openAuthorityLock,
  openDeviceTrustReadGuard,
  withoutAuthorityBusyWait,
} from "./authority-lock.ts";
import { inspectRecoveryFile } from "./recovery.ts";
import { probeFilesystem, type FilesystemProbe } from "./filesystem.ts";
import {
  announceWait,
  waiting,
  ensureIgnoredDirectory,
  acquireFile,
  releaseFile,
  trackConnection,
  adoptPrivateFile,
  cleanupInspectLeftovers,
  copyPrivateFile,
  createPrivateFile,
  ensurePrivateDirectory,
  makePrivateTempDirectory,
  openStoreFile,
  removeDurable,
  reservePrivateFile,
  linkDurable,
  renameDurable,
  writePrivateFile,
  securedFileOps,
  storeFileRevision,
  syncParentDirectory,
  type DirectorySyncPort,
} from "./file-ops.ts";
import type { UpgradeStore } from "../../core/state/index.ts";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type {
  StorePort,
  StoreGuardExit,
  SqlDatabase,
  SqlValue,
  SqlRow,
} from "../../ports/store.ts";
import { assertFilesystem } from "../../core/state/fs-class.ts";
import { ForgeFailure } from "../../contract/failure.ts";
import { NewerStoreError } from "../../core/state/migrations.ts";
import {
  parseStoreGeneration,
  STORE_GENERATION_MAX,
  STORE_GENERATION_TABLE,
} from "../../core/state/generation.ts";
import { privateEntry, type PrivateFileGuard } from "./private-files.ts";

interface Binding {
  exec(sql: string): unknown;
  prepare(sql: string): {
    setReadBigInts?(enabled: boolean): void;
    finalize?(): void;
    columns?: () => readonly { readonly name: string }[];
    columnNames?: readonly string[];
    run(...params: SqlValue[]): {
      changes: number | bigint;
      lastInsertRowid: number | bigint;
    };
    get(...params: SqlValue[]): unknown;
    all(...params: SqlValue[]): unknown[];
  };
  close(): void;
}

export function statementColumnCount(statement: {
  columns?: () => readonly unknown[];
  columnNames?: readonly string[];
}): number {
  return statement.columns?.().length ?? statement.columnNames?.length ?? 0;
}

function readOne(
  raw: Binding,
  sql: string,
  params: readonly SqlValue[] = [],
): SqlRow | undefined {
  const statement = raw.prepare(sql);
  statement.setReadBigInts?.(true);
  try {
    return (statement.get(...params) ?? undefined) as SqlRow | undefined;
  } finally {
    statement.finalize?.();
  }
}

function integer(value: SqlValue | undefined): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value))
    return BigInt(value);
  throw new Error("SQLite integer read failed");
}

function transactionState(raw: Binding) {
  const row = readOne(
    raw,
    `SELECT total_changes() AS total, EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='${STORE_GENERATION_TABLE}') AS generation`,
  );
  return {
    total: integer(row?.total),
    generation: integer(row?.generation) !== 0n,
  };
}

function advanceStoreGeneration(raw: Binding): void {
  const statement = raw.prepare(
    `UPDATE ${STORE_GENERATION_TABLE} SET generation=generation+1 WHERE id=1 AND generation<?`,
  );
  try {
    if (Number(statement.run(STORE_GENERATION_MAX).changes) !== 1)
      throw new Error("Store generation metadata requires repair");
  } finally {
    statement.finalize?.();
  }
}

function requireBusy(error: unknown): void {
  const sqlite = error as NodeJS.ErrnoException & { errcode?: number };
  if (
    sqlite.code !== "SQLITE_BUSY" &&
    ((sqlite.errcode ?? sqlite.errno ?? 0) & 255) !== 5
  )
    throw error;
}

function waitSignal(path: string): string {
  const key = process.platform === "win32" ? path.toLowerCase() : path;
  const hash = createHash("sha256").update(key).digest("hex");
  return join(
    storeTemp(),
    `forge-${process.getuid?.() ?? "user"}-${hash}.waiting`,
  );
}

const pendingTimeout = new WeakMap<Binding, number>();
const unreleased = new WeakSet<Binding>();

function retryTimeout(raw: Binding): void {
  const pending = pendingTimeout.get(raw);
  if (pending !== undefined) {
    raw.exec(`PRAGMA busy_timeout=${pending}`);
    pendingTimeout.delete(raw);
  }
}

function busyTimeout(raw: Binding): number {
  retryTimeout(raw);
  const timeout = Number(readOne(raw, "PRAGMA busy_timeout")?.timeout);
  if (!Number.isSafeInteger(timeout) || timeout < 0)
    throw new Error("Could not read the SQLite busy timeout");
  return timeout;
}

function beginWrite(raw: Binding, signal: string | undefined): void {
  const begin = () => {
    raw.exec("BEGIN IMMEDIATE");
  };
  if (!signal) return begin();
  const timeout = busyTimeout(raw);
  if (!timeout) return begin();
  const start = performance.now();
  const deadline = start + timeout;
  if (existsSync(signal) && waiting(signal)) {
    const until = start + Math.min(timeout / 2, 125);
    const sleep = new Int32Array(new SharedArrayBuffer(4));
    while (waiting(signal)) {
      const left = until - performance.now();
      if (left <= 0) break;
      Atomics.wait(sleep, 0, 0, Math.min(2, left));
    }
  }
  raw.exec("PRAGMA busy_timeout=0");
  let primary: unknown;
  let acquired = false;
  try {
    try {
      begin();
    } catch (error) {
      requireBusy(error);
      const withdraw = announceWait(signal);
      try {
        raw.exec(
          `PRAGMA busy_timeout=${Math.max(0, Math.floor(deadline - performance.now()))}`,
        );
        begin();
      } finally {
        withdraw();
      }
    }
    acquired = true;
  } catch (error) {
    primary = error;
    throw error;
  } finally {
    restoreTimeout(raw, timeout, acquired, primary);
  }
}

function restoreTimeout(
  raw: Binding,
  timeout: number,
  acquired: boolean,
  primary: unknown,
): void {
  try {
    raw.exec(`PRAGMA busy_timeout=${timeout}`);
  } catch (error) {
    pendingTimeout.set(raw, timeout);
    if (!acquired) {
      if (primary instanceof Error)
        Reflect.defineProperty(primary, "cause", {
          value: error,
          configurable: true,
        });
      return;
    }
    try {
      raw.exec("ROLLBACK");
    } catch (rollback) {
      unreleased.add(raw);
      if (error instanceof Error)
        Reflect.defineProperty(error, "cause", {
          value: rollback,
          configurable: true,
        });
    }
    throw error;
  }
}

function transactionWithGeneration<T>(
  raw: Binding,
  body: () => T,
  locked?: () => void,
  beforeCommit?: () => void,
  begin = () => raw.exec("BEGIN IMMEDIATE"),
): T {
  begin();
  try {
    locked?.();
    const before = transactionState(raw);
    const result = body();
    if (before.generation && transactionState(raw).total > before.total)
      advanceStoreGeneration(raw);
    beforeCommit?.();
    raw.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      raw.exec("ROLLBACK");
    } catch (rollback) {
      throw new AggregateError(
        [error, rollback],
        "Transaction and rollback failed",
        { cause: rollback },
      );
    }
    throw error;
  }
}

export interface SqliteLockHandle {
  release(): void;
}

export async function acquireSqliteLock(
  path: string,
  mode: "shared" | "exclusive" | "reserved",
): Promise<SqliteLockHandle> {
  ensurePrivateDirectory(dirname(path));
  try {
    reservePrivateFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const connect = await loadBinding();
  const binding = connect(path, false);
  let released = false;
  try {
    binding.exec("PRAGMA busy_timeout=0");
    const journal = binding.prepare("PRAGMA journal_mode=DELETE");
    try {
      const row = journal.get() as SqlRow | undefined;
      if (String(row?.journal_mode).toLowerCase() !== "delete")
        throw new Error("Lock journal mode is not DELETE");
    } finally {
      journal.finalize?.();
    }
    binding.exec(
      mode === "exclusive"
        ? "BEGIN EXCLUSIVE"
        : mode === "reserved"
          ? "BEGIN IMMEDIATE"
          : "BEGIN",
    );
    if (mode === "shared") {
      const probe = binding.prepare("PRAGMA schema_version");
      try {
        probe.get();
      } finally {
        probe.finalize?.();
      }
    }
  } catch (error) {
    try {
      binding.close();
    } catch {
      throw error;
    }
    throw error;
  }
  const closeQuietly = (): void => {
    try {
      binding.close();
    } catch {
      return;
    }
  };
  return {
    release: (): void => {
      if (released) return;
      released = true;
      try {
        binding.exec("ROLLBACK");
      } catch {
        closeQuietly();
        return;
      }
      closeQuietly();
    },
  };
}

function realStorePath(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    try {
      if (lstatSync(path).isSymbolicLink())
        throw new Error("Dangling store symlink is refused", { cause: error });
    } catch (entryError) {
      if ((entryError as NodeJS.ErrnoException).code !== "ENOENT")
        throw entryError;
    }
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(realStorePath(parent), basename(path));
  }
}

const deviceRecordOpenFailure = "Device record store could not be opened";

function enforceDeviceMode(
  path: string,
  info: Stats,
  mode: number,
  verifyOnly: boolean,
): void {
  const uid = process.geteuid?.();
  if (uid === undefined) return;
  if (info.uid !== uid) throw new Error(deviceRecordOpenFailure);
  if ((info.mode & 0o7777) === mode) return;
  if (verifyOnly) throw new Error(deviceRecordOpenFailure);
  const fd = acquireFile(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const current = fstatSync(fd);
    if (
      current.dev !== info.dev ||
      current.ino !== info.ino ||
      current.uid !== uid
    )
      throw new Error(deviceRecordOpenFailure);
    fchmodSync(fd, mode);
    if ((fstatSync(fd).mode & 0o7777) !== mode)
      throw new Error(deviceRecordOpenFailure);
  } finally {
    releaseFile(fd);
  }
}

function deviceRecordEntry(records: string): Stats | undefined {
  const file = lstatSync(records, { throwIfNoEntry: false });
  if (file && (!file.isFile() || file.nlink !== 1))
    throw new Error(deviceRecordOpenFailure);
  return file;
}

function directoryChain(root: string): string[] {
  const directories = [root];
  for (let directory = root; dirname(directory) !== directory;) {
    directory = dirname(directory);
    directories.push(directory);
  }
  return directories.reverse();
}

function prepareDeviceDirectories(root: string, readOnly: boolean): void {
  const posixUid = process.geteuid?.();
  for (const directory of directoryChain(root)) {
    if (posixUid !== undefined) {
      let entry = lstatSync(directory, { throwIfNoEntry: false });
      if (!entry && !readOnly) {
        try {
          mkdirSync(directory, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        entry = lstatSync(directory);
      }
      if (
        entry &&
        (!entry.isDirectory() ||
          (entry.uid !== 0 && entry.uid !== posixUid) ||
          (directory !== root &&
            (entry.mode & 0o022) !== 0 &&
            (entry.mode & 0o1000) === 0))
      )
        throw new Error(deviceRecordOpenFailure);
    }
    if (lstatSync(join(directory, ".git"), { throwIfNoEntry: false }))
      throw new Error(deviceRecordOpenFailure);
    if (posixUid !== undefined && !readOnly && dirname(directory) !== directory)
      syncParentDirectory(directory);
  }
}

class InterruptedPublication extends Error {
  readonly remedy: string;
  constructor(message: string, kind: "device" | "project" = "device") {
    super(message);
    this.remedy = `Run a command that writes to this ${kind} store with write access, then retry`;
  }
}

function projectDirectoryEntry(path: string): boolean {
  let info: Stats;
  try {
    info = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new Error("Project store directory is not a plain folder");
  if (process.platform === "win32") return true;
  const uid = process.getuid?.();
  if (uid !== undefined && info.uid !== uid)
    throw new Error("Project store directory is not owned by this user");
  if ((info.mode & 0o022) !== 0)
    throw new Error("Project store directory is writable by others");
  return true;
}

export function recoverDevicePublication(
  path: string,
  write: boolean,
  security: PrivateFileGuard | undefined,
  exit: StoreGuardExit,
  kind: "device" | "project" = "device",
  protectProjectDirectory?: PrivateFileGuard,
): void {
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!file?.isFile() || file.nlink !== 2n || !file.ino) return;
  const root = dirname(path);
  if (kind === "project") {
    if (!projectDirectoryEntry(root)) return;
  } else {
    if (!privateEntry(root, true)) return;
    security?.directory(root);
  }
  const prefix = basename(path) + ".reinit-";
  for (const name of readdirSync(root)) {
    if (
      !name.startsWith(prefix) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        name.slice(prefix.length),
      )
    )
      continue;
    const directory = join(root, name);
    if (!privateEntry(directory, true)) continue;
    const release = security?.holdDirectory?.(directory);
    using _held = { [Symbol.dispose]: () => release?.() };
    security?.directory(directory);
    const staged = join(directory, "state.sqlite");
    const candidate = lstatSync(staged, {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (
      !candidate?.isFile() ||
      candidate.dev !== file.dev ||
      candidate.ino !== file.ino ||
      candidate.nlink !== 2n
    )
      continue;
    if (!write)
      throw new InterruptedPublication(
        `${kind === "project" ? "Project" : "Device"} store publication interrupted`,
        kind,
      );
    exit.verify?.();
    const current = lstatSync(path, { bigint: true });
    if (
      current.dev !== file.dev ||
      current.ino !== file.ino ||
      current.nlink !== 2n
    )
      return;
    if (kind === "project") protectProjectDirectory?.directory(root);
    removeDurable(staged);
    return;
  }
}

async function deviceRecordPath(
  path: string,
  readOnly: boolean,
  strictRead: boolean,
  root = realStorePath(dirname(path)),
  createMissingFile = false,
  verifySecurity?: () => PrivateFileGuard | undefined,
  initialize?: (records: string, verify: () => void) => Promise<void>,
): Promise<string | undefined> {
  prepareDeviceDirectories(root, readOnly);
  const records = join(root, basename(path));
  const existing = lstatSync(records, { throwIfNoEntry: false });
  if (readOnly && !existing && !createMissingFile) return;
  if (!lstatSync(root, { throwIfNoEntry: false })) return;

  const directory = lstatSync(root);
  if (!directory.isDirectory()) throw new Error(deviceRecordOpenFailure);
  enforceDeviceMode(root, directory, 0o700, strictRead);
  if (lstatSync(join(root, ".git"), { throwIfNoEntry: false }))
    throw new Error(deviceRecordOpenFailure);
  if (!existing && initialize && (!readOnly || createMissingFile)) {
    assertStoreFilesystem(records, undefined, root, true);
    const identity = assertDeviceRecordIdentity(root, undefined);
    await initialize(records, () => {
      assertDeviceRecordIdentity(root, undefined, identity);
      prepareDeviceDirectories(root, true);
    });
  }
  if (
    initialize &&
    lstatSync(records, { throwIfNoEntry: false })?.nlink === 2
  ) {
    const write = !readOnly || createMissingFile;
    const authority = write
      ? await openAuthorityLock(root, { scope: "device-records" })
      : undefined;
    using _authority = { [Symbol.dispose]: () => authority?.close() };
    const exit = authority
      ? authority.enter(() => prepareDeviceDirectories(root, true))
      : (await openDeviceTrustReadGuard(root, "records.sqlite.lock"))();
    using _publication = { [Symbol.dispose]: exit };
    exit.verify?.();
    recoverDevicePublication(records, write, verifySecurity?.(), exit);
  }
  const file = deviceRecordEntry(records);
  if (file) enforceDeviceMode(records, file, 0o600, strictRead);
  if (!readOnly || file || createMissingFile) return records;
}

function assertDeviceRecordIdentity(
  directoryPath: string,
  file: BigIntStats | undefined,
  expectedDirectory?: BigIntStats,
): BigIntStats {
  const directory = lstatSync(directoryPath, { bigint: true });
  const uid = process.geteuid?.();
  if (
    !directory.isDirectory() ||
    (expectedDirectory !== undefined &&
      (directory.dev !== expectedDirectory.dev ||
        directory.ino !== expectedDirectory.ino)) ||
    (file && (!file.isFile() || file.nlink !== 1n)) ||
    (uid !== undefined &&
      (directory.uid !== BigInt(uid) ||
        (directory.mode & 0o7777n) !== 0o700n ||
        (file &&
          (file.uid !== BigInt(uid) || (file.mode & 0o7777n) !== 0o600n))))
  )
    throw new Error(deviceRecordOpenFailure);
  return directory;
}

export interface PrivateDeviceRoot {
  readonly root: string;
  close(): void;
}

export class MissingDeviceRoot extends Error {}

export function holdPrivateDeviceRoot(
  path: string,
  security: PrivateFileGuard | undefined,
): PrivateDeviceRoot {
  if (!isAbsolute(path)) throw new Error(deviceRecordOpenFailure);
  const root = resolve(path);
  if (process.platform === "win32") {
    if (!security) throw new Error(deviceRecordOpenFailure);
    const location = prepareWindowsDevicePath(root, security, true);
    try {
      if (location.missing)
        throw new MissingDeviceRoot(deviceRecordOpenFailure);
      prepareDeviceDirectories(location.root, true);
      security.directory(location.root);
      return location;
    } catch (error) {
      location.close();
      throw error;
    }
  }
  if (process.geteuid?.() === undefined)
    throw new Error(deviceRecordOpenFailure);
  try {
    if (realpathSync.native(root) !== root)
      throw new Error(deviceRecordOpenFailure);
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === "ENOENT" &&
      !lstatSync(root, { throwIfNoEntry: false })
    )
      throw new MissingDeviceRoot(deviceRecordOpenFailure);
    throw error;
  }
  prepareDeviceDirectories(root, true);
  const fd = openSync(
    root,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    assertDeviceRecordIdentity(
      root,
      undefined,
      fstatSync(fd, { bigint: true }),
    );
    return { root, close: () => closeSync(fd) };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export async function openDeviceRecordStore(
  path: string,
  readOnly: boolean,
  getSecurity: (verifyOnly?: boolean) => PrivateFileGuard | undefined,
  strictRead = false,
  prepareLocation:
    typeof prepareWindowsDevicePath | undefined = process.platform === "win32"
    ? prepareWindowsDevicePath
    : undefined,
  hooks: RestoreHooks = {},
  existingOnly = false,
  busyTimeoutMs?: number,
  initialize?: (records: string, verify: () => void) => Promise<void>,
): Promise<Awaited<ReturnType<StorePort["open"]>> | undefined> {
  const failure = {
    ok: false,
    unavailable: {
      kind: "unavailable",
      reason: deviceRecordOpenFailure,
      remedy: "Use a private local device directory outside Git work trees",
    },
  } as const;
  let location: ReturnType<typeof prepareWindowsDevicePath> | undefined;
  const open = async () => {
    try {
      const noCreate = readOnly || existingOnly;
      let security: PrivateFileGuard | undefined;
      let root: string | undefined;
      if (prepareLocation) {
        security = getSecurity();
        location = prepareLocation(resolve(dirname(path)), security, noCreate);
        root = location.root;
        if (location.missing) {
          if (lstatSync(location.missing, { throwIfNoEntry: false }))
            throw new Error(deviceRecordOpenFailure);
          return;
        }
      }
      const records = await deviceRecordPath(
        path,
        noCreate,
        readOnly && strictRead,
        root,
        existingOnly && !readOnly,
        () => getSecurity(true),
        initialize,
      );
      if (records === undefined) return;
      security ??= getSecurity();
      const result = await createSqliteStore(
        dirname(records),
        security ? { ...hooks, security } : hooks,
        true,
      ).open({
        path: records,
        readOnly,
        existingOnly: readOnly || initialize !== undefined,
        ...(busyTimeoutMs === undefined ? {} : { busyTimeoutMs }),
      });
      return result.ok ? result : failure;
    } catch (error) {
      return error instanceof UnsafeDeviceAncestor ||
        error instanceof InterruptedPublication
        ? {
            ...failure,
            unavailable: {
              ...failure.unavailable,
              reason: error.message,
              remedy: error.remedy,
            },
          }
        : failure;
    }
  };
  const result = await open();
  try {
    location?.close();
  } catch {
    if (result?.ok) await result.handle.close();
    return failure;
  }
  return result;
}

export class StoreRestoringError extends Error {
  readonly code = "restoring";
  constructor(message = "Store is fenced for restore", options?: ErrorOptions) {
    super(message, options);
    this.name = "StoreRestoringError";
  }
}

export function applyDurability(raw: Binding, name: string): void {
  const memory = name === ":memory:";
  raw.exec(
    `PRAGMA journal_mode=DELETE; PRAGMA synchronous=${memory ? "FULL" : "EXTRA"};`,
  );
  if (process.platform === "darwin") raw.exec("PRAGMA fullfsync=ON;");
  const values = ["journal_mode", "synchronous", "fullfsync"].map((pragma) => {
    const statement = raw.prepare(`PRAGMA ${pragma}`);
    try {
      return (statement.get() as SqlRow)[pragma];
    } finally {
      statement.finalize?.();
    }
  });
  const journal = String(values[0]).toLowerCase();
  if (
    journal !== (memory ? "memory" : "delete") ||
    Number(values[1]) !== (memory ? 2 : 3) ||
    (process.platform === "darwin" && Number(values[2]) !== 1)
  )
    throw new StoreRestoringError(
      `Store durability settings did not take: journal_mode=${journal} synchronous=${String(values[1])} fullfsync=${String(values[2])}`,
    );
}

export function sqliteIdentityError(
  error: unknown,
  identityChanged = false,
): unknown {
  if (typeof error !== "object" || error === null) return error;
  // Node exposes errcode; Bun exposes errno/code. Some exec errors retain only
  // the generic message, which needs independent file-identity evidence.
  const vnode =
    ("errcode" in error && error.errcode === 6922) ||
    ("errno" in error && error.errno === 6922) ||
    ("code" in error && error.code === "SQLITE_IOERR_VNODE");
  if (
    vnode ||
    (identityChanged &&
      "message" in error &&
      error.message === "disk I/O error")
  )
    return new StoreRestoringError(
      "Store identity changed (SQLite VNODE); operation refused; reopen required",
      { cause: error },
    );
  return error;
}

function assertSingleLink(
  path: string,
  file:
    | {
        readonly nlink: bigint;
        isFile(): boolean;
        isDirectory(): boolean;
      }
    | undefined,
): void {
  if (file && !file.isFile())
    throw new Error(
      `${path} is ${file.isDirectory() ? "a directory" : "not a regular file"}, expected the Forge store file; move or delete it`,
    );
  // Path-scoped fences cannot exclude hard-link aliases (including NTFS).
  // Refuse them instead of maintaining a second identity-scoped lock protocol.
  if (file && file.nlink > 1n)
    throw new StoreRestoringError(
      "Hard-linked store files are refused; remove extra links before opening or restoring",
    );
}

function changeMarker(path: string): number {
  const fd = acquireFile(path, "r");
  try {
    const counter = Buffer.alloc(4);
    if (readSync(fd, counter, 0, 4, 24) !== 4)
      throw new Error("Store change counter is unreadable");
    return counter.readUInt32BE();
  } finally {
    releaseFile(fd);
  }
}

/** Hosts may bind relative store paths to an explicit absolute base directory. */
export interface RestoreHooks {
  readonly security?: PrivateFileGuard;
  readonly filesystem?: FilesystemProbe;
  readonly step?: (step: string) => void;
  readonly fs?: DirectorySyncPort & {
    renameSync(from: string, to: string): void;
  };
}

export async function loadBinding(): Promise<
  (path: string, readOnly: boolean) => Binding
> {
  let connect: (path: string, readOnly: boolean) => Binding;
  if ("Bun" in globalThis) {
    const specifier = "bun:sqlite";
    const runtime = (await import(specifier)) as {
      Database: new (
        path: string,
        options: {
          readonly: boolean;
          create: boolean;
          safeIntegers: boolean;
        },
      ) => Binding;
    };
    connect = (name, readOnly) =>
      new runtime.Database(name, {
        readonly: readOnly,
        create: !readOnly && name === ":memory:",
        safeIntegers: true,
      });
  } else {
    const { DatabaseSync } = await import("node:sqlite");
    connect = (name, readOnly) =>
      new DatabaseSync(
        name === ":memory:" || readOnly
          ? name
          : `${pathToFileURL(name).href}?mode=rw`,
        { readOnly },
      );
  }
  return (path, readOnly) =>
    trackConnection(path, () => {
      const db = connect(path, readOnly);
      try {
        db.exec("PRAGMA trusted_schema=OFF");
        return db;
      } catch (error) {
        db.close();
        throw error;
      }
    });
}

function assertSameRows(live: SqlDatabase, copy: SqlDatabase): void {
  const names = "SELECT name FROM sqlite_schema WHERE type='table' ORDER BY 1";
  const rows = (db: SqlDatabase) =>
    db.all(names).map(({ name }) => {
      const table = String(name).replaceAll('"', '""');
      const count = db.get(`SELECT count(*) AS n FROM "${table}"`);
      return `${table}:${String(count?.n)}`;
    });
  if (rows(live).join() !== rows(copy).join())
    throw new Error("Store backup does not match the store");
}

function wrap(raw: Binding): SqlDatabase {
  return {
    exec(sql) {
      raw.exec(sql);
    },
    run(sql, params = []) {
      const statement = raw.prepare(sql);
      statement.setReadBigInts?.(true);
      try {
        const result = statement.run(...params);
        return {
          changes: Number(result.changes),
          lastInsertRowid: result.lastInsertRowid,
        };
      } finally {
        statement.finalize?.();
      }
    },
    get(sql, params = []) {
      return readOne(raw, sql, params);
    },
    all(sql, params = []) {
      const statement = raw.prepare(sql);
      statement.setReadBigInts?.(true);
      try {
        return statement.all(...params) as SqlRow[];
      } finally {
        statement.finalize?.();
      }
    },
    prepare(sql, params = []) {
      const statement = raw.prepare(sql);
      statement.setReadBigInts?.(true);
      const columnCount = statementColumnCount(statement);
      let finished = false;
      const finish = (): void => {
        if (finished) return;
        finished = true;
        statement.finalize?.();
      };
      return {
        columnCount,
        all: () => {
          try {
            return statement.all(...params) as SqlRow[];
          } finally {
            finish();
          }
        },
        run: () => {
          try {
            const result = statement.run(...params);
            return {
              changes: Number(result.changes),
              lastInsertRowid: result.lastInsertRowid,
            };
          } finally {
            finish();
          }
        },
      };
    },
    transaction(body) {
      return transactionWithGeneration(raw, body);
    },
  };
}

const superJournalTrailerMagic = Buffer.from("d9d505f920a163d7", "hex");

function assertStandaloneJournal(path: string): void {
  const fd = acquireFile(path, "r");
  try {
    const magic = Buffer.alloc(superJournalTrailerMagic.length);
    const size = fstatSync(fd).size;
    if (
      size >= magic.length &&
      readSync(fd, magic, 0, magic.length, size - magic.length) ===
        magic.length &&
      magic.equals(superJournalTrailerMagic)
    )
      throw new Error("Multi-database rollback journals are refused");
  } finally {
    releaseFile(fd);
  }
}

type Inspection = {
  pinned: number | undefined;
  head?: () => string;
  wal?: Buffer;
  scratch?: Buffer;
  changes: number;
};

function walRevision(
  path: string,
  file: BigIntStats,
  inspection: Inspection,
): string {
  let fd: number;
  try {
    fd = openStoreFile(path, true, undefined, true, false);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return `changed-${++inspection.changes}`;
    throw error;
  }
  try {
    const current = fstatSync(fd, { bigint: true });
    if (
      !current.isFile() ||
      current.dev !== file.dev ||
      current.ino !== file.ino ||
      current.size !== file.size
    )
      return `changed-${++inspection.changes}`;
    const size = Number(file.size);
    const hash = size > 8 * 1024 * 1024 ? createHash("sha256") : undefined;
    const first = !hash && !inspection.wal;
    const buffer = first
      ? Buffer.allocUnsafe(size)
      : (inspection.scratch ??= Buffer.allocUnsafe(256 * 1024));
    let offset = 0;
    while (offset < size) {
      const start = first ? offset : 0;
      const count = readSync(
        fd,
        buffer,
        start,
        Math.min(size - offset, buffer.length - start),
        offset,
      );
      if (!count) return `changed-${++inspection.changes}`;
      if (hash) hash.update(buffer.subarray(0, count));
      else if (
        !first &&
        !buffer
          .subarray(0, count)
          .equals(inspection.wal!.subarray(offset, offset + count))
      )
        return `changed-${++inspection.changes}`;
      offset += count;
    }
    if (first) inspection.wal = buffer;
    return hash?.digest("hex") ?? "unchanged";
  } finally {
    releaseFile(fd);
  }
}

function inspectionStamp(path: string, inspection: Inspection): string {
  const head =
    inspection.head?.() ??
    (inspection.pinned === undefined
      ? ""
      : storeFileRevision(inspection.pinned, inspection));
  if (head === undefined) return `changed-${++inspection.changes}`;
  return ["", "-journal", "-wal"]
    .map((suffix) => {
      const file = lstatSync(path + suffix, {
        bigint: true,
        throwIfNoEntry: false,
      });
      if (!file) return "missing";
      const revision =
        suffix === ""
          ? head
          : suffix === "-wal" && file.isFile() && file.size > 0n
            ? walRevision(path + suffix, file, inspection)
            : "";
      return [file.dev, file.ino, file.size, file.mtimeNs, revision].join(":");
    })
    .join("|");
}

function inspectionFailure(
  path: string,
  inspection: Inspection,
  before: string,
  error: unknown,
) {
  if (error instanceof StoreRestoringError) return error;
  try {
    if (inspectionStamp(path, inspection) !== before)
      return new StoreRestoringError(
        "Store changed during inspection; reopen required",
        { cause: error },
      );
  } catch {
    return error;
  }
  return error;
}

function inspectExisting(
  path: string,
  connect: Awaited<ReturnType<typeof loadBinding>>,
  verify: (db: SqlDatabase) => void,
  fs: DirectorySyncPort | undefined,
  pinned: number | undefined,
  allowCopy = true,
  inspection: Inspection = {
    pinned,
    changes: 0,
  },
  copyFile: (from: string, to: string) => void = copyPrivateFile,
  busyTimeoutMs?: number,
): string {
  const before = inspectionStamp(path, inspection);
  const assertStable = () => {
    if (inspectionStamp(path, inspection) !== before)
      throw new StoreRestoringError(
        "Store changed during inspection; reopen required",
      );
  };
  const sidecars = ["-journal", "-wal", "-shm"];
  const inspect = (name: string, readOnly: boolean): void => {
    const db = connect(name, readOnly);
    try {
      db.exec(`PRAGMA busy_timeout=${storeTimeout(busyTimeoutMs)}`);
      verify(wrap(db));
    } finally {
      db.close();
    }
  };
  const inspectReadOnly = (): boolean => {
    try {
      const header = Buffer.alloc(100);
      if (
        pinned === undefined ||
        readSync(pinned, header, 0, header.length, 0) !== header.length ||
        header[18] !== 1 ||
        header[19] !== 1 ||
        sidecars.some((suffix) =>
          lstatSync(path + suffix, { throwIfNoEntry: false }),
        )
      )
        return false;
      inspect(path, true);
      return true;
    } catch (error) {
      if (error instanceof ForgeFailure || error instanceof NewerStoreError)
        throw inspectionFailure(path, inspection, before, error);
      return false;
    }
  };
  if (inspectReadOnly()) {
    if (!allowCopy) assertStable();
    return before;
  }

  if (!allowCopy)
    throw new StoreRestoringError("Store changed; reopen required");
  let directory: string | undefined;
  let failure: unknown;
  try {
    const tempDir = storeTemp();
    cleanupInspectLeftovers(tempDir);
    directory = makePrivateTempDirectory(
      join(tempDir, `.forge-inspect-${process.pid}-`),
      fs,
    );
    const copy = join(directory, "state.sqlite");
    copyFile(path, copy);
    adoptPrivateFile(copy, fs);
    for (const suffix of sidecars) {
      const entry = lstatSync(path + suffix, { throwIfNoEntry: false });
      if (!entry) continue;
      if (!entry.isFile())
        throw new Error("Store sidecar is not a regular file");
      copyFile(path + suffix, copy + suffix);
      adoptPrivateFile(copy + suffix, fs);
      if (suffix === "-journal") assertStandaloneJournal(copy + suffix);
    }
    assertStable();
    inspect(copy, false);
    if (pinned !== undefined) assertStable();
    return before;
  } catch (error) {
    failure = inspectionFailure(path, inspection, before, error);
    throw failure;
  } finally {
    if (directory)
      removeDurable(directory, { recursive: true, force: true }, fs, failure);
  }
}

function assertStoreFilesystem(
  path: string,
  filesystem?: FilesystemProbe,
  basePath?: string,
  deviceRecords = false,
): void {
  const env = storeEnvironment();
  assertFilesystem(
    {
      path,
      platform: process.platform,
      ...(path === ":memory:"
        ? {}
        : probeFilesystem(dirname(path), filesystem, deviceRecords)),
      cloudRoots: [
        envValue(env, "OneDrive", process.platform),
        envValue(env, "OneDriveConsumer", process.platform),
        envValue(env, "OneDriveCommercial", process.platform),
        envValue(env, "Dropbox", process.platform),
      ]
        .filter((value): value is string => Boolean(value))
        .map((root) => realStorePath(resolve(basePath ?? storeRoot(), root))),
    },
    (message) => {
      process.stderr.write(
        deviceRecords
          ? "Device record store filesystem warning; use a private local device directory\n"
          : message,
      );
    },
  );
}

export async function readStoreCopy<T>(
  file: string,
  read: (db: SqlDatabase) => T,
  run: (...paths: readonly string[]) => {
    readonly status: number | null;
    readonly stdout: string;
  },
  security?: PrivateFileGuard,
  hooks: Pick<RestoreHooks, "filesystem" | "step"> = {},
): Promise<T> {
  const path = realStorePath(resolve(file));
  assertStoreFilesystem(path, hooks.filesystem);
  const connect = await loadBinding();
  if (existsSync(path + ".restore-lock")) throw new StoreRestoringError();
  const before = lstatSync(path, { bigint: true });
  assertSingleLink(path, before);
  const raw = (...paths: string[]): string => {
    const { status, stdout } = run(...paths);
    const reply = (status === 0 ? JSON.parse(stdout) : {}) as {
      head?: string;
      code?: string;
    };
    if (reply.head === undefined)
      throw Object.assign(new Error("Store file could not be read"), reply);
    return reply.head;
  };
  let result!: T;
  inspectExisting(
    path,
    connect,
    (db) => {
      db.exec("PRAGMA query_only=ON; BEGIN");
      result = read(db);
    },
    security && securedFileOps(security),
    undefined,
    true,
    { pinned: undefined, changes: 0, head: () => raw(path) },
    raw,
  );
  if (existsSync(path + ".restore-lock")) throw new StoreRestoringError();
  hooks.step?.("restore-lock-checked");
  const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (current?.dev !== before.dev || current.ino !== before.ino)
    throw new StoreRestoringError();
  return result;
}

export function createSqliteStore(
  basePath: string,
  hooks: RestoreHooks = {},
  deviceRecords = false,
): StorePort {
  if (!isAbsolute(basePath)) throw new Error("Store base must be absolute");
  if (hooks.security)
    hooks = { ...hooks, fs: securedFileOps(hooks.security, hooks.fs) };
  return {
    async open(options) {
      let binding: Binding | undefined;
      let pinned: number | undefined;
      let inspecting = false;
      let releaseDirectory: (() => void) | undefined;
      const release = (): boolean => {
        const close = releaseDirectory;
        releaseDirectory = undefined;
        try {
          close?.();
          return true;
        } catch {
          return false;
        }
      };
      try {
        const path =
          deviceRecords || options.path === ":memory:"
            ? options.path
            : realStorePath(resolve(basePath, options.path));
        assertStoreFilesystem(path, hooks.filesystem, basePath, deviceRecords);
        const fencePath = `${path}.restore-lock`;
        const assertUnfenced = (): void => {
          if (path !== ":memory:" && existsSync(fencePath))
            throw new StoreRestoringError();
        };
        assertUnfenced();
        if (deviceRecords)
          releaseDirectory = hooks.security?.holdDirectory?.(dirname(path));
        const statStore = deviceRecords ? lstatSync : statSync;
        const expectedIdentity =
          path === ":memory:"
            ? undefined
            : deviceRecords
              ? lstatSync(path, { bigint: true, throwIfNoEntry: false })
              : existsSync(path)
                ? statSync(path, { bigint: true })
                : undefined;
        const directory = deviceRecords
          ? assertDeviceRecordIdentity(dirname(path), expectedIdentity)
          : undefined;
        if (deviceRecords) {
          if (options.readOnly) hooks.security?.directory(dirname(path));
        } else assertSingleLink(path, expectedIdentity);
        if (options.existingOnly && expectedIdentity === undefined)
          throw new Error("Existing store is missing; reopen required");
        hooks.step?.("identity-checked");
        const createStoreFile = () => {
          const exit = options.guard?.();
          using _section = { [Symbol.dispose]: () => exit?.() };
          exit?.verify?.();
          return createPrivateFile(path, "wx", hooks.fs);
        };
        // Keep the opened inode pinned across SQLite's open; reject either side
        // of a pathname replacement rather than adopting its newer identity.
        if (path !== ":memory:")
          pinned =
            !options.readOnly && expectedIdentity === undefined
              ? createStoreFile()
              : openStoreFile(
                  path,
                  options.readOnly,
                  hooks.fs,
                  deviceRecords,
                  false,
                );
        hooks.step?.("opening");
        const connect = await loadBinding();
        if (deviceRecords)
          assertDeviceRecordIdentity(
            dirname(path),
            lstatSync(path, { bigint: true }),
            directory,
          );
        const verify = options.verifyExisting;
        if (
          options.busyTimeoutMs !== undefined &&
          (!Number.isSafeInteger(options.busyTimeoutMs) ||
            options.busyTimeoutMs < 0)
        )
          throw new Error("Busy timeout must be a non-negative safe integer");
        const needsInspection =
          !options.readOnly &&
          expectedIdentity &&
          !options.initializing &&
          verify;
        inspecting = Boolean(needsInspection);
        const inspection = { pinned, changes: 0 };
        let inspected: string | undefined;
        let revalidated = false;
        const assertInspectionTarget = (baseline = inspected): number => {
          if (pinned === undefined || !expectedIdentity)
            throw new Error("Store identity could not be pinned");
          const pin = fstatSync(pinned, { bigint: true });
          const current = statStore(path, { bigint: true });
          assertUnfenced();
          assertSingleLink(path, pin);
          assertSingleLink(path, current);
          if (
            pin.dev !== expectedIdentity.dev ||
            pin.ino !== expectedIdentity.ino ||
            pin.dev !== current.dev ||
            pin.ino !== current.ino
          )
            throw new StoreRestoringError(
              "Store identity changed before opening; reopen required",
            );
          if (
            baseline !== undefined &&
            inspectionStamp(path, inspection) !== baseline
          ) {
            const changed = new StoreRestoringError(
              "Store changed after inspection; reopen required",
            );
            if (revalidated || !verify) throw changed;
            try {
              inspected = inspectExisting(
                path,
                connect,
                verify,
                hooks.fs,
                pinned,
                false,
                inspection,
                copyPrivateFile,
                options.busyTimeoutMs,
              );
              revalidated = true;
            } catch (error) {
              if (
                error instanceof ForgeFailure ||
                error instanceof NewerStoreError
              )
                throw error;
              throw changed;
            }
          }
          if (expectedIdentity.size === 0n || current.size === 0n)
            throw new StoreRestoringError(
              "Existing store is empty; explicit initialization required",
            );
          return pinned;
        };
        let beforeGuard: string | undefined;
        if (needsInspection && options.guard) {
          assertInspectionTarget();
          beforeGuard = inspectionStamp(path, inspection);
        }
        const enterInspection = () => {
          try {
            return needsInspection ? options.guard?.() : undefined;
          } catch (error) {
            throw beforeGuard === undefined
              ? error
              : inspectionFailure(path, inspection, beforeGuard, error);
          }
        };
        const exit = enterInspection();
        using _section = { [Symbol.dispose]: () => exit?.() };
        if (needsInspection) {
          const target = assertInspectionTarget(beforeGuard);
          if (!revalidated)
            inspected = inspectExisting(
              path,
              connect,
              verify,
              hooks.fs,
              target,
              true,
              inspection,
              copyPrivateFile,
              options.busyTimeoutMs,
            );
          exit?.verify?.();
          assertInspectionTarget();
        }
        binding = connect(path, options.readOnly);
        hooks.step?.("connected");
        let identity =
          pinned === undefined
            ? undefined
            : fstatSync(pinned, { bigint: true });
        const current =
          path === ":memory:" ? undefined : statStore(path, { bigint: true });
        assertUnfenced();
        if (deviceRecords)
          assertDeviceRecordIdentity(dirname(path), current, directory);
        assertSingleLink(path, identity);
        assertSingleLink(path, current);
        if (
          identity &&
          current &&
          ((expectedIdentity !== undefined &&
            (identity.dev !== expectedIdentity.dev ||
              identity.ino !== expectedIdentity.ino)) ||
            identity.dev !== current.dev ||
            identity.ino !== current.ino)
        )
          throw new Error(
            "Store identity changed while opening; reopen required",
          );
        if (
          !deviceRecords &&
          expectedIdentity &&
          !options.initializing &&
          (expectedIdentity.size === 0n || current?.size === 0n)
        )
          throw new Error(
            "Existing store is empty; explicit initialization required",
          );
        if (needsInspection) assertInspectionTarget();
        if (pinned !== undefined) {
          releaseFile(pinned);
          pinned = undefined;
        }
        inspecting = false;
        binding.exec(
          `PRAGMA busy_timeout=${storeTimeout(options.busyTimeoutMs)}; PRAGMA foreign_keys=ON;`,
        );
        if (!options.readOnly) applyDurability(binding, path);
        const signal =
          options.readOnly || path === ":memory:"
            ? undefined
            : waitSignal(path);
        let db = binding;
        let restoring = false;
        let ownsFence = false;
        let memoryDirectory: string | undefined;
        const syncFile = (name: string): void => {
          const fd = acquireFile(name, "r+");
          try {
            fsyncSync(fd);
          } finally {
            releaseFile(fd);
          }
        };
        const check = (candidate: SqlDatabase): void => {
          const rows = candidate.all("PRAGMA integrity_check");
          if (rows.length !== 1 || rows[0]?.integrity_check !== "ok")
            throw new Error("Snapshot integrity check failed");
          if (candidate.all("PRAGMA foreign_key_check").length)
            throw new Error("Snapshot violates foreign key constraints");
        };
        const prepare = (sql: string): ReturnType<Binding["prepare"]> => {
          const statement = db.prepare(sql);
          statement.setReadBigInts?.(true);
          return statement;
        };
        let closed = false;
        let active = false;
        const statements = new Set<() => void>();
        let snapshotActive = false;
        const assertOpen = (): void => {
          if (closed) throw new Error("Store is closed");
          if (
            restoring ||
            (path !== ":memory:" && !ownsFence && existsSync(fencePath))
          )
            throw new StoreRestoringError();
          if (identity) {
            const current = statSync(path, { bigint: true });
            assertSingleLink(path, current);
            if (identity.dev !== current.dev || identity.ino !== current.ino)
              throw new Error("Store identity changed; reopen required");
          }
        };
        const storeError = (error: unknown): unknown => {
          recordContention(error);
          let changed = false;
          if (identity) {
            try {
              const current = statSync(path, { bigint: true });
              changed =
                current.nlink > 1n ||
                current.dev !== identity.dev ||
                current.ino !== identity.ino;
            } catch {
              // A failed probe must not hide the original SQLite error.
            }
          }
          return sqliteIdentityError(error, changed);
        };
        const storeCall = <T>(body: () => T): T => {
          try {
            return body();
          } catch (error) {
            throw storeError(error);
          }
        };
        const transact = <T>(body: () => T): T => {
          assertOpen();
          if (active) throw new Error("Nested transactions are refused");
          if (snapshotActive)
            throw new Error("Writes cannot share a read snapshot");
          hooks.step?.("write-pre-lock");
          const exit = options.guard?.();
          try {
            return write(body, exit);
          } finally {
            exit?.();
          }
        };
        const write = <T>(body: () => T, exit?: StoreGuardExit): T => {
          hooks.step?.("write-lock-attempt");
          active = true;
          try {
            return transactionWithGeneration(
              db,
              () => {
                assertOpen();
                const result = body();
                if (
                  result !== null &&
                  (typeof result === "object" ||
                    typeof result === "function") &&
                  "then" in result
                )
                  throw new Error("Transaction body must be synchronous");
                return result;
              },
              () => hooks.step?.("write-locked"),
              () => {
                assertOpen();
                exit?.verify?.();
              },
              () => beginWrite(db, signal),
            );
          } catch (error) {
            if (unreleased.has(db)) {
              closed = true;
              for (const cleanup of [...statements, () => db.close()]) {
                try {
                  cleanup();
                } catch (cause) {
                  if (error instanceof Error && error.cause instanceof Error)
                    Reflect.defineProperty(error.cause, "cause", {
                      value: cause,
                      configurable: true,
                    });
                }
              }
            }
            throw error;
          } finally {
            active = false;
          }
        };
        const execute = <T>(body: () => T): T =>
          storeCall(() => {
            assertOpen();
            if (active || snapshotActive) return body();
            if (!options.readOnly) return transact(body);
            const exit = options.guard?.();
            try {
              const result = body();
              exit?.verify?.();
              return result;
            } finally {
              exit?.();
            }
          });
        const value: UpgradeStore = {
          backupUpgrade(label, directory) {
            assertOpen();
            if (path === ":memory:")
              throw new Error("In-memory stores have no backup location");
            if (directory !== undefined)
              ensureIgnoredDirectory(directory, hooks.fs);
            const target = join(directory ?? dirname(path), basename(path));
            const backup = `${target}.before-${label}-${randomUUID()}`;
            const staging = makePrivateTempDirectory(
              `${target}.upgrade-`,
              hooks.fs,
            );
            const staged = join(staging, "backup.sqlite");
            let failed: unknown;
            try {
              const source = connect(path, true);
              try {
                source.exec(`VACUUM INTO '${staged.replaceAll("'", "''")}'`);
              } finally {
                source.close();
              }
              adoptPrivateFile(staged, hooks.fs);
              const copy = connect(staged, true);
              try {
                check(wrap(copy));
                assertSameRows(value, wrap(copy));
              } finally {
                copy.close();
              }
              syncFile(staged);
              linkDurable(staged, backup, hooks.fs);
            } catch (error) {
              failed = error;
              throw error;
            } finally {
              removeDurable(
                staging,
                { recursive: true, force: true },
                hooks.fs,
                failed,
              );
            }
            return {
              name: basename(backup),
              discard: () => removeDurable(backup, { force: true }, hooks.fs),
            };
          },
          exportImage(inspect) {
            assertOpen();
            if (active || snapshotActive)
              throw new Error("Cannot export during a transaction");
            const directory = makePrivateTempDirectory(
              join(storeTemp(), ".forge-export-"),
              hooks.fs,
            );
            const destination = join(directory, "snapshot.db");
            try {
              // SQLite creates a consistent complete image, including WAL contents, without INSERT replay.
              retryTimeout(db);
              db.exec(`VACUUM INTO '${destination.replaceAll("'", "''")}'`);
              adoptPrivateFile(destination, hooks.fs);
              const captured = connect(destination, true);
              try {
                inspect?.(wrap(captured));
              } finally {
                captured.close();
              }
              return new Uint8Array(readFileSync(destination));
            } catch (error) {
              throw storeError(error);
            } finally {
              removeDurable(
                directory,
                { recursive: true, force: true },
                hooks.fs,
              );
            }
          },
          // Restore creates the file fence before taking SQLite's exclusive lock.
          // Every live SQL entry takes BEGIN IMMEDIATE and checks fence + identity
          // under that lock; nested calls reuse it, so queued writers roll back.
          // Final approval holds the exclusive lock and permits reads only.
          // Closing SQLite releases its lock, but the file fence stays through swap.
          // Capture the file change counter at approval and recheck just before
          // rename: an out-of-band commit cancels restore, preserving that write.
          restoreImage(image, validate, prepareCandidate, verify) {
            assertOpen();
            if (options.readOnly || active || snapshotActive)
              throw new Error("Restore requires an idle writable store");
            const exit = options.guard?.();
            using _section = { [Symbol.dispose]: () => exit?.() };
            const memory = path === ":memory:";
            const directory = memory
              ? makePrivateTempDirectory(
                  join(storeTemp(), ".forge-restore-"),
                  hooks.fs,
                )
              : dirname(path);
            const candidatePath = join(
              directory,
              `.restore-${randomUUID()}.db`,
            );
            const previousPath = `${path}.previous-${randomUUID()}`;
            let candidate: Binding | undefined;
            let lock: number | undefined;
            let swapped = false;
            let liveClosed = false;
            let previous = false;
            let releaseFence = true;
            let approvedMarker: number | undefined;
            const priorDb = db;
            const writeTimeout = busyTimeout(priorDb);
            const priorMemoryDirectory = memoryDirectory;
            const step = (name: string): void => {
              hooks.step?.(name);
            };
            try {
              writePrivateFile(candidatePath, image, hooks.fs);
              step("written");
              syncFile(candidatePath);
              step("synced");
              candidate = connect(candidatePath, true);
              check(wrap(candidate));
              validate(wrap(candidate));
              candidate.close();
              candidate = undefined;
              step("validated");
              candidate = connect(candidatePath, false);
              candidate.exec(
                `PRAGMA busy_timeout=${writeTimeout}; PRAGMA foreign_keys=ON`,
              );
              applyDurability(candidate, candidatePath);
              prepareCandidate(wrap(candidate));
              check(wrap(candidate));
              candidate.close();
              candidate = undefined;
              syncFile(candidatePath);
              const approvedCandidate = inspectRecoveryFile(candidatePath);
              step("prepared");
              if (!memory) {
                lock = createPrivateFile(fencePath, "wx", hooks.fs);
                ownsFence = true;
                fsyncSync(lock);
              }
              // A writer lock prevents other SQLite writers changing the target during final approval.
              db.exec("BEGIN EXCLUSIVE");
              try {
                active = true;
                db.exec("PRAGMA query_only=ON");
                verify();
                if (!memory) {
                  assertSingleLink(path, statSync(path, { bigint: true }));
                  approvedMarker = changeMarker(path);
                }
                step("fenced");
                exit?.verify?.();
              } catch (error) {
                db.exec("ROLLBACK");
                throw error;
              } finally {
                active = false;
                db.exec("PRAGMA query_only=OFF");
              }
              db.exec("COMMIT");
              restoring = true;
              if (memory) {
                candidate = connect(candidatePath, false);
                liveClosed = true;
                db = candidate;
                candidate = undefined;
                swapped = true;
                memoryDirectory = directory;
              } else {
                db.close();
                liveClosed = true;
                step("closed");
                if (
                  ["-wal", "-shm", "-journal"].some((suffix) =>
                    existsSync(`${path}${suffix}`),
                  )
                )
                  throw new Error(
                    "Other store connections or sidecars prevent replacement",
                  );
                copyPrivateFile(path, previousPath, hooks.fs);
                previous = true;
                syncFile(previousPath);
                step("retained");
                const currentCandidate = inspectRecoveryFile(candidatePath);
                if (
                  JSON.stringify(currentCandidate) !==
                  JSON.stringify(approvedCandidate)
                )
                  throw new Error("Candidate identity drift before swap");
                const current = statSync(path, { bigint: true });
                assertSingleLink(path, current);
                if (
                  current.dev !== identity?.dev ||
                  current.ino !== identity.ino ||
                  changeMarker(path) !== approvedMarker
                )
                  throw new Error(
                    "Store changed after final approval; restore refused",
                  );
                exit?.verify?.();
                renameDurable(candidatePath, path, hooks.fs);
                swapped = true;
                step("renamed");
                db = connect(path, false);
              }
              db.exec(
                `PRAGMA busy_timeout=${writeTimeout}; PRAGMA foreign_keys=ON`,
              );
              applyDurability(db, memory ? candidatePath : path);
              check(wrap(db));
              validate(wrap(db));
              step("verified");
              if (!memory) identity = statSync(path, { bigint: true });
              else {
                priorDb.close();
                if (priorMemoryDirectory)
                  removeDurable(
                    priorMemoryDirectory,
                    {
                      recursive: true,
                      force: true,
                    },
                    hooks.fs,
                  );
              }
            } catch (error) {
              candidate?.close();
              candidate = undefined;
              try {
                if (liveClosed && memory) {
                  db.close();
                  db = priorDb;
                  memoryDirectory = priorMemoryDirectory;
                  swapped = false;
                }
                if (liveClosed && !memory) {
                  if (swapped) {
                    try {
                      db.close();
                    } catch {
                      /* The replacement may not have opened. */
                    }
                    if (previous) {
                      renameDurable(previousPath, path, hooks.fs);
                    }
                  }
                  db = connect(path, false);
                  db.exec(
                    `PRAGMA busy_timeout=${writeTimeout}; PRAGMA foreign_keys=ON`,
                  );
                  applyDurability(db, path);
                  identity = statSync(path, { bigint: true });
                }
              } catch (recoveryError) {
                releaseFence = false;
                closed = true;
                throw new AggregateError(
                  [error, recoveryError],
                  "Restore and rollback failed; store remains fenced",
                  { cause: recoveryError },
                );
              }
              throw storeError(error);
            } finally {
              restoring = false;
              ownsFence = false;
              candidate?.close();
              if (lock !== undefined) {
                closeSync(lock);
                if (releaseFence) removeDurable(fencePath, undefined, hooks.fs);
              }
              // In-memory handles keep the staged database open until handle.close().
              if (!memory || !swapped)
                removeDurable(candidatePath, { force: true }, hooks.fs);
              if (memory && !swapped)
                removeDurable(
                  directory,
                  { recursive: true, force: true },
                  hooks.fs,
                );
            }
          },
          readSnapshot(read) {
            return storeCall(() => {
              assertOpen();
              if (active)
                throw new Error("Cannot read a snapshot during a transaction");
              if (snapshotActive)
                throw new Error("Nested snapshots are refused");
              const exit = options.guard?.();
              let queryOnly = false;
              let began = false;
              try {
                retryTimeout(db);
                db.exec("PRAGMA query_only=ON");
                queryOnly = true;
                db.exec("BEGIN");
                began = true;
                snapshotActive = true;
                const metadata = parseStoreGeneration(
                  readOne(
                    db,
                    `SELECT identity,generation FROM ${STORE_GENERATION_TABLE} WHERE id=1`,
                  ),
                );
                const value = read();
                if (
                  value !== null &&
                  (typeof value === "object" || typeof value === "function") &&
                  "then" in value
                )
                  throw new Error("Snapshot read must be synchronous");
                exit?.verify?.();
                db.exec("COMMIT");
                began = false;
                return { ...metadata, value };
              } catch (error) {
                try {
                  if (began) db.exec("ROLLBACK");
                } catch (rollback) {
                  throw new AggregateError(
                    [error, rollback],
                    "Snapshot read and rollback failed",
                    { cause: rollback },
                  );
                }
                throw error;
              } finally {
                snapshotActive = false;
                if (queryOnly) db.exec("PRAGMA query_only=OFF");
                exit?.();
              }
            });
          },
          exec(sql) {
            execute(() => db.exec(sql));
          },
          run(sql, params = []) {
            return execute(() => {
              const statement = prepare(sql);
              try {
                const result = statement.run(...params);
                return {
                  changes: Number(result.changes),
                  lastInsertRowid: result.lastInsertRowid,
                };
              } finally {
                statement.finalize?.();
              }
            });
          },
          get(sql, params = []) {
            return execute(() => {
              const statement = prepare(sql);
              try {
                return (statement.get(...params) ?? undefined) as
                  SqlRow | undefined;
              } finally {
                statement.finalize?.();
              }
            });
          },
          all(sql, params = []) {
            return execute(() => {
              const statement = prepare(sql);
              try {
                return statement.all(...params) as SqlRow[];
              } finally {
                statement.finalize?.();
              }
            });
          },
          prepare(sql, params = []) {
            const statement = prepare(sql);
            const columnCount = statementColumnCount(statement);
            const finish = (): void => {
              if (statements.delete(finish)) statement.finalize?.();
            };
            statements.add(finish);
            const guarded = <T>(body: () => T): T => {
              try {
                return execute(body);
              } catch (error) {
                finish();
                throw error;
              }
            };
            return {
              columnCount,
              all: () =>
                guarded(() => {
                  try {
                    return statement.all(...params) as SqlRow[];
                  } finally {
                    finish();
                  }
                }),
              run: () =>
                guarded(() => {
                  try {
                    const result = statement.run(...params);
                    return {
                      changes: Number(result.changes),
                      lastInsertRowid: result.lastInsertRowid,
                    };
                  } finally {
                    finish();
                  }
                }),
            };
          },
          transaction(body) {
            return storeCall(() => transact(body));
          },
          withoutBusyWait(body) {
            assertOpen();
            const timeout = busyTimeout(db);
            db.exec("PRAGMA busy_timeout=0");
            try {
              return withoutAuthorityBusyWait(body);
            } finally {
              pendingTimeout.set(db, timeout);
              retryTimeout(db);
            }
          },
        };
        if (!release())
          throw new Error("Store directory handle could not be closed");
        return {
          ok: true,
          handle: {
            ownership: "owned",
            value,
            close() {
              if (!closed) {
                db.close();
                closed = true;
                if (memoryDirectory)
                  removeDurable(
                    memoryDirectory,
                    { recursive: true, force: true },
                    hooks.fs,
                  );
              }
              return Promise.resolve();
            },
          },
        };
      } catch (error) {
        recordContention(error);
        release();
        if (pinned !== undefined) releaseFile(pinned);
        binding?.close();
        if (error instanceof ForgeFailure || error instanceof NewerStoreError)
          throw error;
        return {
          ok: false,
          unavailable: {
            kind: "unavailable",
            reason:
              inspecting && !(error instanceof StoreRestoringError)
                ? "Store could not be inspected; reopen required"
                : String(error),
            remedy: "Use a supported runtime and a readable local store path",
          },
        };
      }
    },
  };
}

/** Both runtime and OS access stay at this boundary. */
export const sqliteStore: StorePort = {
  open(options) {
    return createSqliteStore(storeRoot()).open(options);
  },
};
