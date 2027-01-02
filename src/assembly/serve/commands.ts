import { windowsDeletePending } from "../../adapters/process/windows-delete-pending.ts";
import { hostname } from "node:os";
import {
  validateOrigin,
  validateProject,
  validateRemoteOrigin,
} from "../../adapters/http/index.ts";
import { approveHomeStart } from "./home-approval.ts";
import { homeMachine } from "./home-machine.ts";
import { loginProgress, type CloudLoginDeps } from "../cloud-login.ts";
import { cliOperation } from "../../contract/mcp.ts";
import { cliWords } from "../../contract/naming.ts";
import {
  approvalChannel,
  approvalRequest,
  background,
  child,
  control,
  homeRunning,
  serveUntilStopped,
  startupFailure,
} from "./background.ts";
import {
  inspect,
  readPrivateText,
  writePrivateTextAtomic,
} from "../../adapters/fs/durable-io.ts";
import { windowsPrivateFiles } from "../../adapters/process/windows-acl.ts";
import {
  PrivateAccessFailure,
  privateFileGuard,
  protectPrivateFile,
  requirePrivateEntry,
} from "../../adapters/store-sqlite/private-files.ts";
import { quoteArgument } from "../../adapters/node-runtime/catalog.ts";
import { createServer, isIP } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { defaultCloudFetch } from "../../adapters/http/index.ts";
import { isPrivateOriginHost } from "../../adapters/http/origin.ts";
import {
  directoryEntries,
  ensurePrivateDirectory,
  pathExists,
  reservePrivateFile,
} from "../../adapters/store-sqlite/file-ops.ts";
import {
  loadBinding,
  statementColumnCount,
} from "../../adapters/store-sqlite/index.ts";
import { ForgeFailure } from "../../contract/failure.ts";
import { validateWithSchema } from "../../contract/schema.ts";
import { bindContext } from "../../contract/context.ts";
import { refuse } from "../../core/trust/index.ts";
import type { Warning } from "../../generated/types.ts";
import type { SqlDatabase, SqlRow, SqlValue } from "../../ports/store.ts";
import { agentSession } from "../identity.ts";
import { attendedSession } from "../approval.ts";
import { ProjectStore, type ProjectHandle } from "../../serve/project-store.ts";
import {
  randomToken,
  Registry,
  requireCompatibleReader,
} from "../../serve/registry.ts";
import { isServeProjectName } from "../../serve/project-name.ts";
import { isBusy, switchToWal } from "../../serve/wal.ts";
import type { V3Host } from "#serve-bridge";
import { createWsServerPort } from "../../adapters/ws-server/index.ts";
import { SYNC_WS_MAX_PAYLOAD } from "../../serve/sync.ts";
import { createServeServer } from "../../serve/server.ts";
import {
  acquireServeSharedLock,
  acquireServeUpLock,
  backupServeData,
  restoreServeData,
  type OpenServeDatabase,
} from "./backup.ts";

export type { V3Call, V3Host, V3HostOptions } from "#serve-bridge";

let bridgePromise: Promise<typeof import("#serve-bridge")> | undefined;

const serveBridge = () => (bridgePromise ??= import("#serve-bridge"));

export async function createServeV3Host(options?: {
  readonly prefix?: string;
  readonly env?: unknown;
}): Promise<V3Host> {
  return (await serveBridge()).createV3Host(options ?? {});
}
import type { ForegroundHandler } from "../first-party.ts";

type Connect = Awaited<ReturnType<typeof loadBinding>>;
type Binding = ReturnType<Connect>;

export function wrapBinding(binding: Binding): SqlDatabase & { close(): void } {
  let depth = 0;
  let counter = 0;
  const prepareStatement = (sql: string): ReturnType<Binding["prepare"]> => {
    const statement = binding.prepare(sql);
    statement.setReadBigInts?.(true);
    return statement;
  };
  return {
    exec(sql) {
      binding.exec(sql);
    },
    run(sql, params: readonly SqlValue[] = []) {
      const statement = prepareStatement(sql);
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
    get(sql, params: readonly SqlValue[] = []) {
      const statement = prepareStatement(sql);
      try {
        return (statement.get(...params) ?? undefined) as SqlRow | undefined;
      } finally {
        statement.finalize?.();
      }
    },
    all(sql, params: readonly SqlValue[] = []) {
      const statement = prepareStatement(sql);
      try {
        return statement.all(...params) as SqlRow[];
      } finally {
        statement.finalize?.();
      }
    },
    prepare(sql: string, params: readonly SqlValue[] = []) {
      const statement = prepareStatement(sql);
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
    transaction<T>(body: () => T): T {
      if (depth > 0) {
        counter += 1;
        const name = `forge_serve_sp_${counter}`;
        binding.exec(`SAVEPOINT ${name}`);
        depth += 1;
        try {
          const result = body();
          binding.exec(`RELEASE ${name}`);
          return result;
        } catch (error) {
          try {
            binding.exec(`ROLLBACK TO ${name}`);
            binding.exec(`RELEASE ${name}`);
          } catch {
            throw error;
          }
          throw error;
        } finally {
          depth -= 1;
        }
      }
      binding.exec("BEGIN IMMEDIATE");
      depth = 1;
      try {
        const result = body();
        binding.exec("COMMIT");
        return result;
      } catch (error) {
        try {
          binding.exec("ROLLBACK");
        } catch {
          throw error;
        }
        throw error;
      } finally {
        depth = 0;
      }
    },
    close() {
      binding.close();
    },
  };
}

interface OpenMeta {
  readonly transaction: SqlDatabase["transaction"];
  readonly registry: Registry;
  readonly dataDir: string;
  close(): void;
}

function serveDataDir(args: Record<string, unknown>): string {
  const dataDir = args.dataDir;
  if (typeof dataDir !== "string" || dataDir === "")
    refuse("INPUT_INVALID", "dataDir must be a non-empty string");
  return resolve(dataDir);
}

async function openMeta(dataDir: string, readOnly: boolean): Promise<OpenMeta> {
  ensurePrivateDirectory(dataDir);
  const metaPath = join(dataDir, "serve-meta.sqlite");
  try {
    reservePrivateFile(metaPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const connect = await loadBinding();
  const binding = connect(metaPath, false);
  binding.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
  const db = wrapBinding(binding);
  try {
    requireCompatibleReader(db);
    if (!readOnly) await switchToWal(db);
    else {
      db.exec("PRAGMA query_only=ON");
      if (!db.get("SELECT 1 FROM sqlite_schema WHERE name='serve_seals'"))
        refuseUninitialized();
    }
    return {
      registry: new Registry(db),
      dataDir,
      transaction: (body) => db.transaction(body),
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

function projectStores(meta: OpenMeta): Promise<ProjectStore> {
  return loadBinding().then((connect) => {
    const open = (path: string): Promise<SqlDatabase> => {
      ensurePrivateDirectory(dirname(path));
      try {
        reservePrivateFile(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const binding = connect(path, false);
      binding.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
      return Promise.resolve(wrapBinding(binding));
    };
    const openReadOnly = (path: string): Promise<SqlDatabase | undefined> => {
      if (!pathExists(path)) return Promise.resolve(undefined);
      const binding = connect(path, true);
      try {
        binding.exec("PRAGMA busy_timeout=5000");
      } catch (error) {
        binding.close();
        throw error;
      }
      return Promise.resolve(wrapBinding(binding));
    };
    return new ProjectStore(
      meta.registry,
      meta.dataDir,
      open,
      (db) => {
        (db as unknown as { close(): void }).close();
      },
      openReadOnly,
    );
  });
}

function refuseUninitialized(): never {
  refuse("INPUT_INVALID", "Run forge serve init first");
}

function requireInitialized(meta: OpenMeta): void {
  if (!meta.registry.initialized) refuseUninitialized();
}

function requireProjectName(project: string): string {
  if (!isServeProjectName(project))
    refuse("INPUT_INVALID", "project must be a valid project name");
  return project;
}

export const openDatabaseAt: OpenServeDatabase = async (path) => {
  const connect = await loadBinding();
  const binding = connect(path, false);
  binding.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
  return wrapBinding(binding);
};

async function closeAsWarning(
  close: () => Promise<void> | void,
  warnings: Warning[],
  message: string,
): Promise<void> {
  try {
    await close();
  } catch {
    warnings.push({ code: "UNAVAILABLE", message });
  }
}

function stringArg(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value === "")
    refuse("INPUT_INVALID", `${key} must be a non-empty string`);
  return value;
}

type Execute = (
  meta: OpenMeta,
  args: Record<string, unknown>,
  signal: AbortSignal | undefined,
  warnings: Warning[],
) => Promise<object> | object;

function registeredProject(meta: OpenMeta, args: Record<string, unknown>) {
  requireInitialized(meta);
  const project = requireProjectName(stringArg(args, "project"));
  const record = meta.registry.project(project);
  if (record === undefined)
    refuse("INPUT_INVALID", "Project is not registered");
  return record;
}

const projectHandler = (
  execute: (
    handle: ProjectHandle,
    args: Record<string, unknown>,
  ) => Promise<object>,
  existingOnly = false,
): ForegroundHandler => {
  const run = handler(async (meta, args, _signal, warnings) => {
    const { projectId, path } = registeredProject(meta, args);
    const stores = await projectStores(meta);
    if (existingOnly && !pathExists(path || stores.pathFor(projectId)))
      refuse(
        "INPUT_INVALID",
        "No waiting device request has this id. List the device requests again.",
      );
    let result: object | undefined;
    let failure: unknown;
    let failed = false;
    try {
      result = await execute(await stores.open(projectId), args);
    } catch (error) {
      failed = true;
      failure = error;
    }
    await closeAsWarning(
      () => stores.closeAll({ checkpoint: false }),
      failed ? [] : warnings,
      "Could not close the project database.",
    );
    if (failed) throw failure;
    return result!;
  }, existingOnly);
  return async (...call) => {
    try {
      return await run(...call);
    } catch (error) {
      if (isBusy(error))
        refuse(
          "UNAVAILABLE",
          "The Serve database is busy. Run the command again.",
          { retry: "safe" },
        );
      throw error;
    }
  };
};

const ownerHandler = (
  execute: Parameters<typeof projectHandler>[0],
  existingOnly = true,
): ForegroundHandler => {
  const run = projectHandler(execute, existingOnly);
  return async (...call) => {
    if (agentSession(process.env))
      refuse(
        "HUMAN_REQUIRED",
        "Only the owner can decide a device request. Run this command yourself, outside an agent session.",
      );
    if (
      (call[1].declaredOp ?? call[0].op) === "serve.device-ticket" &&
      !attendedSession({ env: process.env })
    )
      refuse(
        "HUMAN_REQUIRED",
        "Run forge serve device ticket yourself in a terminal.",
      );
    return run(...call);
  };
};

export async function waitForServeStop(
  signal?: AbortSignal,
  ready?: string,
): Promise<void> {
  if (signal?.aborted) return;
  let stop: (() => void) | undefined;
  try {
    await new Promise<void>((resolveStop) => {
      stop = (): void => resolveStop();
      signal?.addEventListener("abort", stop, { once: true });
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      if (ready) process.stderr.write(ready);
    });
  } finally {
    if (stop !== undefined) {
      signal?.removeEventListener("abort", stop);
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  }
}

type HomeFailureKind = PrivateAccessFailure["kind"] | "unknown";

function diskAdvice(error: unknown): string | undefined {
  while (error instanceof Error) {
    const { code, errcode, errno } = error as NodeJS.ErrnoException & {
      errcode?: number;
    };
    const sqlite =
      (errcode ??
        (typeof code === "string" && code.startsWith("SQLITE_")
          ? errno
          : undefined) ??
        0) & 255;
    if (code === "ENOSPC" || code === "SQLITE_FULL" || sqlite === 13)
      return "The disk is full. Free space and retry.";
    if (code === "ELOOP")
      return "The folder path contains a loop of links. Use a direct path to the folder.";
    if (code === "EROFS" || code === "SQLITE_READONLY" || sqlite === 8)
      return "The disk is read-only. Make it writable and retry.";
    if (code === "EACCES" || code === "EPERM" || code === "SQLITE_PERM")
      return "Your account lacks permission. Grant it read and write access to the folder and its files.";
    if (
      code === "SQLITE_NOTADB" ||
      code === "SQLITE_CORRUPT" ||
      sqlite === 26 ||
      sqlite === 11
    )
      return "This is not a valid SQLite database. Stop Serve and restore a trusted copy.";
    error = error.cause;
  }
}

export function homeFailure(kind: HomeFailureKind, error?: unknown): string {
  const advice = diskAdvice(error);
  if (advice) return advice;
  return (
    "The Serve home folder could not be made private. " +
    {
      unknown:
        "Check that you can read and change permissions on the folder and its files.",
      owner: "The folder or a database file is not owned by you.",
      shared:
        "The permissions may allow other accounts to read or change the home. Restrict access to your account.",
      link: "Expected a plain folder and regular files without links.",
      disk: "Check disk space and your permission to read and write the folder.",
    }[kind]
  );
}

function accessKind(error: unknown): HomeFailureKind {
  if (error instanceof PrivateAccessFailure) return error.kind;
  return error instanceof Error && error.cause
    ? accessKind(error.cause)
    : "unknown";
}

const SERVE_HOME_DATABASES = [
  "serve-meta.sqlite",
  "serve.lock.sqlite",
] as const;

const SQLITE_SIDE_SUFFIXES = ["-wal", "-shm", "-journal"] as const;

const ADMIN_TOKEN_TEMP_FILE =
  /^admin\.token\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

function serveHomeEntryName(name: string): string {
  return process.platform === "win32" ? name.toLowerCase() : name;
}

function isServeHomeDatabaseFile(name: string): boolean {
  const key = serveHomeEntryName(name);
  const suffix = SQLITE_SIDE_SUFFIXES.find((value) => key.endsWith(value));
  const base = suffix ? key.slice(0, -suffix.length) : key;
  if (!base.endsWith(".sqlite")) return false;
  if ((SERVE_HOME_DATABASES as readonly string[]).includes(base)) return true;
  return isServeProjectName(base.slice(0, -".sqlite".length));
}

function serveHomeFiles(dataDir: string): string[] {
  return directoryEntries(dataDir)
    .filter((name) => {
      const key = serveHomeEntryName(name);
      return (
        isServeHomeDatabaseFile(name) ||
        key === "admin.token" ||
        ADMIN_TOKEN_TEMP_FILE.test(key)
      );
    })
    .map((name) => join(dataDir, name));
}

function transientServeEntry(file: string): boolean {
  const name = serveHomeEntryName(basename(file));
  return (
    SQLITE_SIDE_SUFFIXES.some((suffix) => name.endsWith(suffix)) ||
    ADMIN_TOKEN_TEMP_FILE.test(name)
  );
}

function departedServeEntry(file: string): boolean {
  if (!transientServeEntry(file)) return false;
  const entry = inspect(file);
  if (!entry) return true;
  return (
    process.platform === "win32" &&
    entry.isFile() &&
    entry.nlink === 1n &&
    windowsDeletePending(file)
  );
}

export function checkedEntry<T>(file: string, check: () => T): T | undefined {
  try {
    return check();
  } catch (error) {
    if (departedServeEntry(file)) return undefined;
    if (error instanceof Error) Object.assign(error, { path: file });
    throw error;
  }
}

export function homeDetail(
  error: unknown,
  root: string,
  step?: string,
): string {
  let name = step ? "Home" : "";
  while (error instanceof Error) {
    const { code, path } = error as NodeJS.ErrnoException;
    const file = path && dirname(path) === root ? basename(path) : "";
    if (isServeHomeDatabaseFile(file)) name = file;
    const key = serveHomeEntryName(file);
    if (key === "admin.token" || ADMIN_TOKEN_TEMP_FILE.test(key)) name = file;
    const api = /^Windows security API failed \((\d+)\)$/.exec(error.message);
    const tool =
      /^Private ACL application or verification failed \(((?:icacls|whoami)\.exe exit -?\d+):/;
    const system =
      typeof code === "string" ? code.match(/^E[A-Z0-9]+$/)?.[0] : undefined;
    const reason = api
      ? "Windows " + api[1]
      : (system ?? tool.exec(error.message)?.[1]);
    if (reason)
      return " (" + [step, name, reason].filter(Boolean).join(" ") + ")";
    error = error.cause;
  }
  return name ? " (" + [step, name].filter(Boolean).join(" ") + ")" : "";
}

function checkServeHomeFiles(
  paths: string[],
  native: ReturnType<typeof windowsPrivateFiles>,
  verify: ReturnType<typeof privateFileGuard>,
  step: (label: string, file?: string) => boolean,
  allowRepair = false,
): { hasToken: boolean; toHarden: string[] } {
  let hasToken = false;
  const toHarden: string[] = [];
  for (const file of paths) {
    if (!step("owner", file)) continue;
    const token = serveHomeEntryName(basename(file)) === "admin.token";
    const entry = checkedEntry(file, () =>
      requirePrivateEntry(native, file, false, true),
    );
    if (!entry) continue;
    if (token) hasToken = true;
    if (!step("access", file)) continue;
    try {
      checkedEntry(file, () => verify.file(file));
    } catch (error) {
      if (!allowRepair || token) throw error;
      toHarden.push(file);
    }
  }
  return { hasToken, toHarden };
}

export function hasServeLock(dataDir: string): boolean {
  try {
    const lock = join(dataDir, "serve.lock.sqlite");
    if (!inspect(lock)) return false;
    const native = windowsPrivateFiles();
    requirePrivateEntry(native, dataDir, true, true);
    checkedEntry(lock, () => requirePrivateEntry(native, lock, false, true));
    for (const suffix of SQLITE_SIDE_SUFFIXES) {
      const side = lock + suffix;
      if (inspect(side))
        checkedEntry(side, () =>
          requirePrivateEntry(native, side, false, true),
        );
    }
    return true;
  } catch (error) {
    const reason = homeFailure(accessKind(error), error);
    refuse("UNAVAILABLE", reason + homeDetail(error, dataDir, "lock check"));
  }
}

class ChangedHomeEntry extends Error {}

export async function secureServeUpHome(
  dataDir: string,
  files: () => ReturnType<typeof windowsPrivateFiles> = windowsPrivateFiles,
): Promise<void> {
  const fileEntries = new Map<string, ReturnType<typeof requirePrivateEntry>>();
  const retries = new Map<string, number>();
  const seen = new Set<string>();
  class HomeLimit extends Error {}
  const lateEntryLimit = 128;
  const temporaryKey = "token temporary";
  let limit: number | undefined;
  let label = "initialize";
  let current = dataDir;
  const identity = (file: string) => {
    const before = fileEntries.get(file);
    const after = inspect(file);
    if (
      file !== dataDir &&
      transientServeEntry(file) &&
      (!after ||
        (before && after.ino !== before.ino && departedServeEntry(file)))
    ) {
      fileEntries.delete(file);
      return false;
    }
    if (
      !after ||
      (before && (after.dev !== before.dev || after.ino !== before.ino))
    )
      throw new ChangedHomeEntry();
    fileEntries.set(file, after);
    return true;
  };
  const step = (next: string, file = dataDir) => {
    label = next;
    current = file;
    return file === dataDir || identity(file);
  };
  const keyOf = (file: string) => {
    const name = serveHomeEntryName(basename(file));
    return ADMIN_TOKEN_TEMP_FILE.test(name) ? temporaryKey : name;
  };
  function list() {
    step("list");
    const paths = serveHomeFiles(dataDir);
    for (const file of paths) {
      if (seen.has(file)) continue;
      if (limit !== undefined && seen.size >= limit) {
        current = file;
        throw new HomeLimit();
      }
      seen.add(file);
    }
    limit ??= seen.size + lateEntryLimit;
    return paths;
  }
  function pass() {
    step("initialize");
    const native = files();
    step("create");
    const created = !pathExists(dataDir);
    if (created) ensurePrivateDirectory(dataDir);
    step("owner");
    identity(dataDir);
    requirePrivateEntry(native, dataDir, true, true);
    const verify = privateFileGuard(native, {
      requireOwner: true,
      verifyOnly: true,
    });
    const paths = list();
    const { hasToken, toHarden } = checkServeHomeFiles(
      paths,
      native,
      verify,
      step,
      true,
    );
    step("directory access");
    identity(dataDir);
    if (!created && hasToken) verify.directory(dataDir);
    else privateFileGuard(native, { requireOwner: true }).directory(dataDir);
    for (const file of toHarden) {
      if (!step("apply ACL", file)) continue;
      checkedEntry(file, () => {
        const check = () => {
          identity(dataDir);
          requirePrivateEntry(native, file, false, true);
          if (!identity(file)) throw new ChangedHomeEntry();
        };
        check();
        protectPrivateFile(native, file);
        check();
      });
    }
    step("verify directory");
    verify.directory(dataDir);
    const checked = new Set<string>();
    let temporaryRounds = 0;
    let rounds = 0;
    for (;;) {
      const pending = list().filter((file) => !checked.has(file));
      if (!pending.length) break;
      const temporary = pending.find((file) => keyOf(file) === temporaryKey);
      if (
        ++rounds > lateEntryLimit + 1 ||
        (temporary && ++temporaryRounds > 3)
      ) {
        current = temporary ?? pending[0]!;
        throw new HomeLimit();
      }
      checkServeHomeFiles(pending, native, verify, step);
      for (const file of pending) if (fileEntries.has(file)) checked.add(file);
    }
    for (const file of fileEntries.keys()) step("final identity", file);
    step("folder identity");
    identity(dataDir);
  }
  for (;;) {
    try {
      pass();
      return Promise.resolve();
    } catch (cause) {
      if (cause instanceof HomeLimit)
        refuse(
          "UNAVAILABLE",
          "The Home folder keeps changing. Run the command again." +
            homeDetail(Object.assign(cause, { path: current }), dataDir, label),
        );
      let error = cause;
      if (fileEntries.has(dataDir)) {
        try {
          identity(dataDir);
        } catch (failure) {
          step("folder identity");
          error = failure;
        }
      }
      if (current !== dataDir && !(error instanceof ChangedHomeEntry)) {
        try {
          if (!identity(current)) error = new ChangedHomeEntry();
        } catch (failure) {
          error = failure;
        }
      }
      const key = keyOf(current);
      const count = retries.get(key) ?? 0;
      if (
        error instanceof ChangedHomeEntry &&
        current !== dataDir &&
        transientServeEntry(current) &&
        count < 2
      ) {
        fileEntries.delete(current);
        retries.set(key, count + 1);
        continue;
      }
      const failure = Object.assign(new Error("", { cause: error }), {
        path: current,
      });
      refuse(
        "UNAVAILABLE",
        (error instanceof ChangedHomeEntry
          ? "The Home folder or file changed during the check. Run the command again."
          : homeFailure(accessKind(error), error)) +
          homeDetail(failure, dataDir, label),
      );
    }
  }
}

const SERVE_HOME_FILES = [...SERVE_HOME_DATABASES, "admin.token"] as const;

function requireServeHomeFolder(dataDir: string): void {
  const folder = inspect(dataDir);
  if (!folder) return;
  if (!folder.isDirectory() || folder.isSymbolicLink())
    refuse("UNAVAILABLE", homeFailure("link"));
  const requireOwner = () => {
    if (
      process.platform !== "win32" &&
      folder.uid !== BigInt(process.geteuid!())
    )
      refuse("UNAVAILABLE", homeFailure("owner"));
  };
  let entries: string[];
  try {
    entries = directoryEntries(dataDir);
  } catch (error) {
    requireOwner();
    throw error;
  }
  requireServeHomeContents(entries);
  requireOwner();
  if (
    process.platform === "linux" &&
    entries.length === 0 &&
    folder.mode & 0o4000n
  )
    refuse(
      "UNAVAILABLE",
      "This empty folder has the setuid bit set. Run chmod u-s,go=,u+rwx on it before starting.",
    );
  if (
    process.platform !== "win32" &&
    folder.mode & 0o044n &&
    !(folder.mode & 0o022n) &&
    entries.length === 0
  )
    refuse(
      "UNAVAILABLE",
      "Other accounts can read the names in this empty folder. Restrict access before starting: run chmod 700 on it.",
    );
  if (process.platform !== "win32" && folder.mode & 0o022n)
    refuse(
      "UNAVAILABLE",
      "Other accounts can write in this folder. Use a new folder name and Forge will create it privately. If this folder is empty, run chmod 700 on it. If it contains files, check who owns them first.",
    );
}

function requireServeHomeContents(entries: readonly string[]): void {
  if (
    entries.length === 0 ||
    entries.some((name) => {
      const key = serveHomeEntryName(name);
      return (
        (SERVE_HOME_FILES as readonly string[]).includes(key) ||
        key.startsWith(".serve-restore-")
      );
    })
  )
    return;
  refuse(
    "INPUT_CONFLICT",
    "This folder is not empty and does not contain a Forge Serve home. Use a new or empty folder for --data-dir." +
      (entries.includes("lost+found")
        ? " This looks like the top of a disk. Use a folder inside it, such as --data-dir <that folder>/forge."
        : ""),
  );
}

const handler =
  (execute?: Execute, existingOnly = false): ForegroundHandler =>
  async ({ op, input, context, dryRun }, target, _paths, signal) => {
    const bound = bindContext(target.declaration, context);
    if (!bound.ok) throw new ForgeFailure(bound.error);
    if (bound.context.variant !== "stateless")
      refuse("INPUT_INVALID", "Serve commands are stateless.");
    if (dryRun && target.declaration.effects.length)
      refuse("UNAVAILABLE", "This operation has no dry-run contract");
    if (validateWithSchema(target.inputSchema, input, "redacted").length)
      refuse("INPUT_INVALID", "Invalid serve arguments.");
    const args = input as Record<string, unknown>;
    const dataDir = serveDataDir(args);
    const declaredOp = target.declaredOp ?? op;
    if (!execute)
      return {
        ok: true,
        op,
        status: "OK",
        result: await control(
          dataDir,
          declaredOp === "serve.stop",
          cliWords(cliOperation(target))![0],
        ),
        warnings: [],
      };
    const readOnly = target.declaration.effects.length === 0;
    const registryExists = () => pathExists(join(dataDir, "serve-meta.sqlite"));
    if (
      (readOnly || existingOnly) &&
      !registryExists() &&
      !pathExists(join(dataDir, "serve.lock.sqlite"))
    )
      refuseUninitialized();
    if (declaredOp === "serve.up") requireServeHomeFolder(dataDir);
    const secureHome =
      declaredOp === "serve.up" && process.platform === "win32";
    const lockFirst = secureHome && hasServeLock(dataDir);
    if (secureHome && !lockFirst) await secureServeUpHome(dataDir);
    const openFailure = (error: unknown): never => {
      const detail = homeDetail(error, dataDir);
      if (declaredOp === "serve.start" && detail)
        refuse("UNAVAILABLE", homeFailure("disk", error) + detail);
      throw error;
    };
    const lock = await (
      declaredOp === "serve.up" || declaredOp === "serve.start"
        ? acquireServeUpLock
        : acquireServeSharedLock
    )(dataDir).catch((error: unknown) => {
      if (error instanceof ForgeFailure) throw error;
      if (declaredOp !== "serve.start") return openFailure(error);
      const advice = diskAdvice(error);
      refuse(
        "UNAVAILABLE",
        "Could not open serve.lock.sqlite. " +
          (advice ??
            "Check that it is a readable, writable SQLite file and retry.") +
          homeDetail(error, dataDir),
      );
    });
    let meta: OpenMeta;
    try {
      if (lockFirst) await secureServeUpHome(dataDir);
      if ((readOnly || existingOnly) && !registryExists())
        refuseUninitialized();
      meta = await openMeta(dataDir, readOnly).catch(openFailure);
    } catch (error) {
      lock.release();
      throw error;
    }
    try {
      const warnings: Warning[] = [];
      let result: object | undefined;
      let failure: unknown;
      let failed = false;
      try {
        result = await execute(meta, args, signal, warnings);
      } catch (error) {
        failed = true;
        failure = error;
      }
      const previous = warnings.length;
      await closeAsWarning(
        () => meta.close(),
        warnings,
        "Could not close the Serve registry.",
      );
      if (failed) {
        if (declaredOp === "serve.up" && !child && warnings.length > previous)
          process.stderr.write(
            "Warning: Could not close the Serve registry.\n",
          );
        throw failure;
      }
      return { ok: true, op, status: "OK", result: result!, warnings };
    } finally {
      lock.release();
    }
  };

const offlineHandler =
  (
    execute: (
      args: Record<string, unknown>,
      warnings: Warning[],
    ) => Promise<object> | object,
  ): ForegroundHandler =>
  async ({ op, input, context, dryRun }, target, _paths, _signal) => {
    const bound = bindContext(target.declaration, context);
    if (!bound.ok) throw new ForgeFailure(bound.error);
    if (bound.context.variant !== "stateless")
      refuse("INPUT_INVALID", "Serve commands are stateless.");
    if (dryRun && target.declaration.effects.length)
      refuse("UNAVAILABLE", "This operation has no dry-run contract");
    if (validateWithSchema(target.inputSchema, input, "redacted").length)
      refuse("INPUT_INVALID", "Invalid serve arguments.");
    const warnings: Warning[] = [];
    const result = await execute(input as Record<string, unknown>, warnings);
    return { ok: true, op, status: "OK", result, warnings };
  };

export const foreground: ReadonlyMap<string, ForegroundHandler> = new Map([
  ["serve.init", handler((meta) => initialize(meta))],
  ["serve.register", handler(register)],
  [
    "serve.device-mint",
    projectHandler(async ({ db, seal }, args) => {
      const issued = await (
        await createServeV3Host()
      ).tokens.issue(
        db,
        seal,
        {
          device: stringArg(args, "device"),
          session: stringArg(args, "session"),
          agent: typeof args.agent === "string" ? args.agent : null,
          harness: typeof args.harness === "string" ? args.harness : null,
          ...(typeof args.publicKey === "string"
            ? { publicKey: args.publicKey }
            : {}),
          ttlMs: Number(args.ttlMs),
        },
        Date.now(),
      );
      return {
        id: issued.id,
        token: issued.token,
        device: issued.device,
        expiresAt: issued.expiresAt,
      };
    }),
  ],
  [
    "serve.device-revoke",
    projectHandler(async ({ db, seal }, args) => {
      const { tokens } = await createServeV3Host();
      const id = stringArg(args, "id");
      return { revoked: tokens.revoke(db, seal, id, Date.now()).id };
    }),
  ],
  [
    "serve.device-list",
    handler(async (meta, args) => {
      const { projectId, path } = registeredProject(meta, args);
      const file = path || join(meta.dataDir, `${projectId}.sqlite`);
      if (!pathExists(file)) return { devices: [] };
      const db = await openDatabaseAt(file);
      try {
        db.exec("PRAGMA query_only=ON");
        return {
          devices: (await serveBridge()).listDevices(
            db,
            meta.registry.sealFor(projectId),
          ),
        };
      } finally {
        db.close();
      }
    }, true),
  ],
  [
    "serve.device-requests",
    handler(async (meta, args) => {
      const { projectId, path } = registeredProject(meta, args);
      const file =
        path === "" ? join(meta.dataDir, `${projectId}.sqlite`) : path;
      if (!pathExists(file)) return { requests: [] };
      const { pendingDevices } = await serveBridge();
      const db = await openDatabaseAt(file);
      try {
        db.exec("PRAGMA query_only=ON");
        const seal = meta.registry.sealFor(projectId);
        return { requests: pendingDevices(db, seal, Date.now()) };
      } finally {
        db.close();
      }
    }),
  ],
  [
    "serve.device-approve",
    ownerHandler(async ({ db, seal }, args) => {
      const { approveDevice } = await serveBridge();
      const id = stringArg(args, "id");
      const fingerprint = stringArg(args, "fingerprint");
      return approveDevice(db, seal, id, fingerprint, Date.now());
    }),
  ],
  [
    "serve.device-deny",
    ownerHandler(async ({ db, seal }, args) => {
      const { denyDevice } = await serveBridge();
      return denyDevice(db, seal, stringArg(args, "id"), Date.now());
    }),
  ],
  [
    "serve.device-ticket",
    ownerHandler(async ({ db, seal, projectId }, args) => {
      const origin = validateRemoteOrigin(stringArg(args, "origin"), false);
      const device = stringArg(args, "device");
      const ttl = args.ttlMs === undefined ? {} : { ttlMs: Number(args.ttlMs) };
      const { id, secret, expiresAt } = (await serveBridge()).issueDeviceTicket(
        db,
        seal,
        projectId,
        { device, ...ttl },
        Date.now(),
      );
      const payload = { v: 1, origin, project: projectId, id, secret };
      const ticket =
        "fjt1." + Buffer.from(JSON.stringify(payload)).toString("base64url");
      return {
        id,
        ticket,
        device,
        project: projectId,
        role: "worker",
        expiresAt,
      };
    }, false),
  ],
  [
    "serve.device-ticket-cancel",
    ownerHandler(async ({ db, seal }, args) =>
      (await serveBridge()).cancelDeviceTicket(
        db,
        seal,
        stringArg(args, "id"),
        Date.now(),
      ),
    ),
  ],
  ...serverOperations(listener()),
  [
    "serve.backup",
    offlineHandler((args) =>
      backupServeData({
        dataDir: stringArg(args, "dataDir"),
        outDir: stringArg(args, "out"),
        openDatabase: openDatabaseAt,
      }),
    ),
  ],
  [
    "serve.restore",
    offlineHandler(async (args, warnings) => {
      const host = await createServeV3Host();
      try {
        const { backupTime, ...result } = await restoreServeData({
          fromDir: stringArg(args, "from"),
          dataDir: stringArg(args, "dataDir"),
          openDatabase: openDatabaseAt,
          rotateRestoreEpoch: (db) => host.sync.rotateEpoch(db),
        });
        warnings.push({
          code: "RESTORE_ROLLBACK",
          message: `Restored the backup from ${backupTime}. Changes made after the backup are lost. Issue, comment, note and decision numbers used since then may be given to different work, so older references can point to the wrong item. Refresh clients. Check writes sent just before the restore before sending them again.`,
        });
        return result;
      } finally {
        await host.close();
      }
    }),
  ],
]);

function listener(): { start: Start } {
  return {
    async start(meta, args, signal, verify, check) {
      requireInitialized(meta);
      const stores = await projectStores(meta);
      const port = typeof args.port === "number" ? args.port : 0;
      const deviceProject =
        typeof args.deviceRequests === "string"
          ? requireProjectName(args.deviceRequests)
          : undefined;
      const bind = typeof args.bind === "string" ? args.bind : "127.0.0.1";
      let host: V3Host;
      let server: ReturnType<typeof createServeServer>;
      try {
        host = await createServeV3Host({ env: process.env });
        server = createServeServer({
          registry: meta.registry,
          projects: stores,
          handler: host.handler,
          streams: host.streams,
          ...(deviceProject !== undefined
            ? {
                deviceRequests: {
                  project: deviceProject,
                  isPrivateOriginHost,
                  handle: (await serveBridge()).handleDeviceRequest,
                },
              }
            : {}),
          tokens: host.tokens,
          sync: host.sync,
          sockets: createWsServerPort({ maxPayload: SYNC_WS_MAX_PAYLOAD }),
          testV3:
            args.testV3 === true || process.env.FORGE_SERVE_TEST_V3 === "1",
        });
      } catch (error) {
        await stores.closeAll().catch(() => undefined);
        throw error;
      }
      let address: Awaited<ReturnType<typeof server.listen>> | undefined;
      let failure: unknown;
      let failed = false;
      try {
        await check?.();
        signal?.throwIfAborted();
        address = await server.listen(port, bind);
        const ready = await verify?.(address);
        const { host, port: boundPort } = address;
        await serveUntilStopped(
          meta.dataDir,
          "http://" +
            (host.includes(":") ? "[" + host + "]" : host) +
            ":" +
            boundPort,
          meta.registry.projects().map((p) => p.projectId),
          ready,
          (s) => waitForServeStop(s, child ? undefined : ready),
          signal,
        );
      } catch (error) {
        failed = true;
        failure = error;
      }
      const warnOnClose =
        failed &&
        ((!child && verify !== undefined) ||
          (signal?.aborted && failure === signal.reason));
      const close = async (
        name: "server" | "host",
        shutdown: () => Promise<void>,
      ) => {
        try {
          await shutdown();
        } catch (error) {
          if (warnOnClose)
            process.stderr.write(
              `Warning: Could not close the ${name} cleanly.\n`,
            );
          if (!failed) {
            failed = true;
            failure = error;
          }
        }
      };
      await close("server", () => server.close());
      await close("host", () => host.close());
      if (failed || !address) throw failure;
      return { host: address.host, port: address.port };
    },
  };
}
function initialize(meta: OpenMeta, token?: string) {
  return { dataDir: meta.dataDir, adminToken: meta.registry.init(token) };
}

function register(meta: OpenMeta, args: Record<string, unknown>) {
  requireInitialized(meta);
  const project = requireProjectName(stringArg(args, "project"));
  const path = join(meta.dataDir, `${project}.sqlite`);
  const record = meta.registry.register(project, path, Date.now());
  return { project: record.projectId, path: record.path };
}

type Address = { host: string; port: number };

type Start = (
  meta: OpenMeta,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  verify?: (address: Address) => Promise<string>,
  check?: () => Promise<void>,
) => Promise<Address>;

function serverOperations({
  start,
}: {
  start: Start;
}): [string, ForegroundHandler][] {
  return [
    ["serve.status", handler()],
    ["serve.stop", handler()],
    ["serve.start", handler((meta, args, signal) => start(meta, args, signal))],
    ["serve.up", serveUp()],
  ];
}

const startingHomes = new Set<string>();
const PLAIN_HOSTNAME =
  /^(?=.{1,253}\.?$)[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?(?:\.[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?)*\.?$/;

const addressHelp = (noun: string) =>
  `--host must be one address or plain host name of this device, such as 127.0.0.1 or its private network address. forge ${noun} start still accepts all addresses.`;

function exactAddress(host: string) {
  const url = host.includes(":") ? `http://[${host}]` : `http://${host}`;
  if (!URL.canParse(url)) return false;
  const hostname = new URL(url).hostname;
  if (["0.0.0.0", "[::]", "[::ffff:0:0]"].includes(hostname)) return false;
  if (isIP(host) !== 0) return true;
  if (host.endsWith(".") && isIP(host.slice(0, -1)) !== 0) return false;
  if (!/^[\p{L}\p{M}\p{N}_.-]+$/u.test(host) || isIP(hostname)) return false;
  return (
    PLAIN_HOSTNAME.test(hostname) &&
    (host.toLowerCase() === hostname || /\P{ASCII}/u.test(host))
  );
}

type ApprovalDeps = Pick<CloudLoginDeps, "fetch" | "now" | "wait" | "progress">;
export function serveUp(deps: ApprovalDeps = {}): ForegroundHandler {
  return async (...call) => {
    const start = listener().start;
    if (
      child ||
      (call[0].input as Record<string, unknown>)?.background === true
    )
      return up(start, deps, ...call);
    const stop = new AbortController();
    const detach = () => {
      process.off("SIGINT", cancel);
      process.off("SIGTERM", cancel);
    };
    const cancel = () => {
      detach();
      stop.abort();
    };
    call[3] = call[3] ? AbortSignal.any([call[3], stop.signal]) : stop.signal;
    process.once("SIGINT", cancel);
    process.once("SIGTERM", cancel);
    try {
      return await up(start, deps, ...call);
    } finally {
      detach();
    }
  };
}
async function up(
  start: Start,
  deps: ApprovalDeps,
  ...call: Parameters<ForegroundHandler>
) {
  const words = cliWords(cliOperation(call[1]))!;
  const command = "forge " + words.join(" ");
  const args = { ...(call[0].input as Record<string, unknown>) };
  call[0] = { ...call[0], input: args };
  if (typeof args.approve !== "string" && agentSession(process.env))
    refuse(
      "HUMAN_REQUIRED",
      `Run ${command} yourself outside an agent session.`,
    );
  if (typeof args.host === "string" && !exactAddress(args.host))
    refuse("INPUT_INVALID", addressHelp(words[0]));
  const project = requireProjectName(stringArg(args, "project"));
  let step = "open home";
  let resumeProject: string | undefined;
  let done = "nothing";
  let reason = homeFailure("disk");
  const bindHelp = "Check the host and port.";
  let check: (() => Promise<void>) | undefined;
  let release: (() => void) | undefined;
  if (typeof args.approve === "string") {
    if (typeof args.host !== "string" || !isIP(args.host))
      refuse("INPUT_INVALID", "Add --host with a literal IP address.");
    if (typeof args.port !== "number" || !args.port)
      refuse("INPUT_INVALID", "Add --port with a fixed nonzero port.");
    if (
      call[0].dryRun ||
      validateWithSchema(call[1].inputSchema, args, "redacted").length
    )
      refuse("INPUT_INVALID", "Check serve up --help.");
    const request =
      child && args.background === true ? approvalRequest() : args.approve;
    const split = request.lastIndexOf("/");
    const origin = validateOrigin(request.slice(0, split));
    const target = {
      origin,
      project: validateProject(request.slice(split + 1)),
    };

    if (!child) {
      if (homeRunning(serveDataDir(args), args.background !== true))
        refuse(
          "UNAVAILABLE",
          `Home is already running. Run forge ${words[0]} stop first.`,
        );
      const probe = createServer((socket) => socket.destroy());
      try {
        const { host, port } = args;
        await new Promise<void>((resolve, reject) => {
          probe.once("error", reject);
          probe.listen(port, host, () =>
            probe.close((error) => (error ? reject(error) : resolve())),
          );
        });
      } catch (error) {
        step = "start";
        reason = bindHelp;
        return failStart(error);
      }
    }
    if (args.background === true && !child) return launch();
    const folder = serveDataDir(args);
    args.dataDir = folder;
    const stop = new AbortController();
    const channel =
      child && args.background === true ? approvalChannel(stop) : undefined;
    const progress = channel?.progress ?? deps.progress ?? loginProgress;
    const cancel = () => stop.abort();
    const signal = call[3]
      ? AbortSignal.any([call[3], stop.signal])
      : stop.signal;
    if (child) process.once("SIGINT", cancel);
    try {
      signal.throwIfAborted();
      const machine = await homeMachine(
        call[2].deviceRoot,
        target,
        deps.now,
        signal,
      );
      progress(
        `Machine: ${hostname()}. Approval service: ${origin}/${target.project}`,
      );
      const approved = await approveHomeStart({
        ...deps,
        ...target,
        signal,
        progress,
        homeProject: project,
        folder,
        address: args.host,
        port: args.port,
        background: args.background === true,
        ...(channel ? { pending: channel.pending } : {}),
        deviceKeyId: machine.deviceKeyId,
        signingPublicKey: machine.signingPublicKey,
      });
      await channel?.check();
      const owner = await machine.commit(approved, signal);
      if (owner) progress("Pinned Forge owner SHA-256: " + owner);
      channel?.finish();
      call[3] = signal;
      check = channel?.check;
      release = () => process.off("SIGINT", cancel);
    } catch (error) {
      channel?.finish(
        error instanceof ForgeFailure
          ? error.error.message
          : "Approval failed.",
      );
      if (signal.aborted)
        refuse(
          "HOME_START_REFUSED",
          "Approval cancelled. Run serve up --approve again.",
        );
      throw error;
    } finally {
      if (!release) process.off("SIGINT", cancel);
    }
  }
  if (args.background === true && !child && !call[0].dryRun) return launch();
  async function launch() {
    if (validateWithSchema(call[1].inputSchema, args, "redacted").length)
      refuse("INPUT_INVALID", `Check ${command} --help.`);
    const warnings: Warning[] = [];
    return {
      ok: true as const,
      op: call[0].op,
      status: "OK" as const,
      result: await background(
        serveDataDir(args),
        args,
        words,
        warnings,
        call[3],
      ),
      warnings,
    };
  }
  const run = handler(async (meta, input, signal) => {
    const { registry, dataDir } = meta;
    await check?.();
    signal?.throwIfAborted();
    step = "init";
    reason = "Check the private admin.token file and directory permissions.";
    const file = join(dataDir, "admin.token");
    const security =
      process.platform === "win32"
        ? privateFileGuard(windowsPrivateFiles(), {
            requireOwner: true,
            verifyOnly: pathExists(file),
          })
        : undefined;
    if (security) security.directory(dataDir);
    else {
      const folder = inspect(dataDir);
      if (
        !folder?.isDirectory() ||
        folder.uid !== BigInt(process.geteuid!()) ||
        (folder.mode & 0o4777n) !== 0o700n
      ) {
        reason = homeFailure(
          !folder?.isDirectory()
            ? "link"
            : folder.uid !== BigInt(process.geteuid!())
              ? "owner"
              : folder.mode & 0o077n
                ? "shared"
                : "disk",
        );
        throw new Error();
      }
    }
    if (!registry.initialized)
      meta.transaction(() => {
        if (registry.initialized || pathExists(file)) return;
        const secret = randomToken("forge_admin_");
        writePrivateTextAtomic(file, secret);
      });
    const identity = inspect(file);
    if (!identity) {
      reason = `Restore your private copy of admin.token to that folder with the same private permissions, or save the original token from forge ${words[0]} init there as admin.token.`;
      throw new Error();
    }
    security?.file(file);
    const token = readPrivateText(
      dataDir,
      file,
      128,
      identity,
      undefined,
      false,
      false,
      "allow-setgid-sticky",
    ).trim();
    if (!/^forge_admin_[A-Za-z0-9_-]{43}$/.test(token)) throw new Error();
    if (!registry.initialized) initialize(meta, token);
    if (!registry.isAdmin(token)) throw new Error();
    done = "home initialized";
    step = "register";
    reason = "Check the project name and registry.";
    if (!registry.project(project)) {
      const existing = registry.projects()[0];
      if (existing) {
        resumeProject = existing.projectId;
        reason =
          "Different project in this home. Use its registered name or register another project explicitly.";
        throw new Error();
      }
      register(meta, input);
    }
    done += ", project registered";
    step = "start";
    reason = bindHelp;
    return start(
      meta,
      {
        bind:
          typeof input.host === "string" && !isIP(input.host)
            ? new URL("http://" + input.host).hostname
            : input.host,
        port: input.port ?? 8787,
      },
      signal,
      async ({ host, port }) => {
        done += ", listening";
        if (!exactAddress(host)) {
          reason = addressHelp(words[0]);
          throw new Error();
        }
        const origin = `http://${host.includes(":") ? "[" + host + "]" : host}:${port}`;
        step = "health";
        reason = "The listener failed its health check.";
        const probe = async (path: string, credential?: string) => {
          const response = await defaultCloudFetch(origin + path, {
            method: "GET",
            redirect: "manual",
            signal: AbortSignal.timeout(5000),
            headers: credential
              ? { authorization: "Bearer " + credential }
              : {},
          });
          const body = (await response.json()) as {
            ok?: boolean;
            value?: { members?: unknown };
          };
          if (!response.ok || body.ok !== true) throw new Error();
          return body.value;
        };
        await probe("/healthz");
        if (!child) signal?.throwIfAborted();
        step = "verify project";
        reason = "Authenticated project check failed.";
        const result = await probe("/p/" + project + "/members", token);
        if (!Array.isArray(result?.members)) throw new Error();
        if (!child) signal?.throwIfAborted();
        step = "stop";
        reason = "Could not close the server cleanly.";
        return `Forge ready at ${origin} for ${project}. Admin token in admin.token under --data-dir.\n`;
      },
      check,
    );
  });
  try {
    if (call[0].dryRun) return await run(...call);
    const key = serveHomeEntryName(serveDataDir(args));
    if (startingHomes.has(key))
      refuse("UNAVAILABLE", "A start is already in progress for this home.");
    startingHomes.add(key);
    try {
      return await run(...call);
    } finally {
      startingHomes.delete(key);
    }
  } catch (error) {
    if (release && call[3]?.aborted && error === call[3].reason)
      refuse(
        "HOME_START_REFUSED",
        "Approval cancelled. Run serve up --approve again.",
      );
    return failStart(error);
  } finally {
    release?.();
  }
  function failStart(error: unknown): never {
    if (step === "open home" && error instanceof ForgeFailure) {
      if (error.error.code === "INPUT_INVALID" || call[0].dryRun) throw error;
      reason = error.error.message;
    }
    if (call[3]?.aborted && error === call[3].reason)
      reason = "Start cancelled.";
    else if (step === "open home" || step === "init") {
      reason = diskAdvice(error) ?? reason;
      reason += homeDetail(error, serveDataDir(args));
    }
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE")
      reason = "Port already in use. Stop the other listener.";
    const flags = Object.entries(args)
      .map(([key, value]) => {
        if (key === "dataDir") return "--data-dir <same folder>";
        const arg = String(
          key === "project" ? (resumeProject ?? value) : value,
        );
        return (
          "--" +
          key +
          " " +
          (/[\\/]/.test(arg) ? "<same value>" : quoteArgument(arg))
        );
      })
      .join(" ");
    startupFailure(`Failed at ${step}. ${reason} Retry ${command}.`);
    refuse(
      "UNAVAILABLE",
      `Failed at ${step}. Completed: ${done}. ${reason} Retry: ${command} ${flags}`,
    );
  }
}
