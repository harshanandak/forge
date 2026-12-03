import { closeSync, fstatSync, lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { ForgeFailure } from "../../contract/failure.ts";
import { classifyFilesystem } from "../../core/state/fs-class.ts";
import { resolveIn } from "../fs/index.ts";
import {
  createPrivateFile,
  ensurePrivateDirectory,
  openStoreFile,
} from "./file-ops.ts";
import { probeFilesystem, type FilesystemProbe } from "./filesystem.ts";
import type { StoreGuardExit } from "../../ports/store.ts";
import { loadBinding } from "./index.ts";

export interface AuthorityLock {
  enter(check: () => void): StoreGuardExit;
  close(): void;
}

interface Hooks {
  readonly busyTimeout?: number;
  readonly step?: (
    name: "create" | "pin" | "begin" | "rollback" | "close" | "unpin",
  ) => void;
  readonly onAsync?: () => void;
  readonly filesystem?: FilesystemProbe;
}

type Connection = ReturnType<Awaited<ReturnType<typeof loadBinding>>>;
interface Shared {
  readonly identity: string;
  db?: Connection;
  fd?: number;
  close?: () => void;
  rollback?: () => void;
  refs: number;
  depth: number;
  poisoned?: true;
}
const paths = new Map<string, string>();
const locks = new Map<string, Shared>();
let noWait = 0;
let checking = 0;
export const checkingAuthority = (): boolean => checking > 0;

export function withoutAuthorityBusyWait<T>(body: () => T): T {
  noWait++;
  try {
    return body();
  } finally {
    noWait--;
  }
}

function refusal(message: string, retry: "safe" | "never" = "never") {
  return new ForgeFailure({ code: "UNAVAILABLE", retry, message });
}
const unsafe = () =>
  refusal(
    "The project write-authority lock is unsafe. Keep .forge/authority.lock at its original path.",
  );
const poisoned = () =>
  refusal(
    "The project write-authority lock could not be released. Restart Forge.",
  );
const contention =
  "Another Forge process is changing this project's write authority; try again.";

function identity(path: string): string | undefined {
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!file) return;
  if (!file.isFile() || file.nlink !== 1n || file.size !== 0n) throw unsafe();
  return fileIdentity(file);
}

function fileIdentity(file: { dev: bigint; ino: bigint }): string {
  return `${file.dev}:${file.ino}`;
}

export async function openAuthorityLock(
  root: string,
  hooks: Hooks = {},
): Promise<AuthorityLock> {
  const connect = await loadBinding();
  try {
    const sharedRoot = realpathSync.native(root);
    const name = ".forge/authority.lock";
    const key = join(sharedRoot, name);
    const resolvePath = () => resolveIn(sharedRoot, name, "refuse");
    const path = resolvePath();
    const parent = dirname(path);
    if (
      (paths.get(key) ?? path) !== path ||
      classifyFilesystem({
        path: parent,
        platform: process.platform,
        ...probeFilesystem(parent, hooks.filesystem),
      }).risk === "refuse"
    )
      throw unsafe();
    const previous = locks.get(path);
    if (previous?.poisoned) throw poisoned();
    if (!identity(path) && !previous) {
      ensurePrivateDirectory(parent);
      hooks.step?.("create");
      try {
        closeSync(createPrivateFile(path, "wx"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    const current = identity(path);
    if (!current || (previous && previous.identity !== current)) throw unsafe();
    const shared: Shared = previous ?? { identity: current, refs: 0, depth: 0 };
    locks.set(path, shared);
    paths.set(key, path);

    const matches = (fd: number) => {
      try {
        return (
          resolvePath() === path &&
          identity(path) === current &&
          fileIdentity(fstatSync(fd, { bigint: true })) === current
        );
      } catch {
        return false;
      }
    };
    const verify = () => {
      if (shared.fd === undefined || !matches(shared.fd)) throw unsafe();
    };
    const connection = () => {
      if (shared.db) return shared.db;
      const fd = openStoreFile(path, true, undefined, true, false);
      let db: Connection | undefined;
      shared.close = () => {
        delete shared.db;
        delete shared.fd;
        delete shared.close;
        try {
          db?.close();
          closeSync(fd);
          if (db) hooks.step?.("close");
          hooks.step?.("unpin");
        } catch {
          shared.poisoned = true;
        }
      };
      try {
        shared.fd = fd;
        hooks.step?.("pin");
        verify();
        db = connect(path, false);
        db.exec("PRAGMA journal_mode=MEMORY");
        verify();
        return (shared.db = db);
      } catch (error) {
        shared.close();
        throw error;
      }
    };
    const openConnection = () => {
      try {
        return connection();
      } catch {
        throw shared.poisoned ? poisoned() : unsafe();
      }
    };
    openConnection();
    shared.refs++;
    let closed = false;
    return {
      enter(check) {
        if (closed) throw unsafe();
        if (shared.poisoned) throw poisoned();
        let db = openConnection();
        const rollback = () => {
          try {
            hooks.step?.("rollback");
            db.exec("ROLLBACK");
          } catch {
            shared.close?.();
          }
        };
        if (!shared.depth) {
          for (let attempt = 0; ; attempt++) {
            begin(db, hooks);
            if (shared.fd !== undefined && matches(shared.fd)) break;
            rollback();
            if (shared.poisoned) throw poisoned();
            if (attempt) throw unsafe();
            if (!shared.db) db = openConnection();
          }
          shared.rollback = rollback;
        }
        shared.depth++;
        let active = true;
        const exit = Object.assign(
          () => {
            if (!active) return;
            active = false;
            if (--shared.depth) return;
            const release = shared.rollback;
            delete shared.rollback;
            release?.();
            if (!shared.refs) shared.close?.();
          },
          { verify },
        );
        checking++;
        try {
          verify();
          synchronous(check);
          if (hooks.onAsync)
            queueMicrotask(() => {
              if (active) hooks.onAsync?.();
            });
          return exit;
        } catch (error) {
          exit();
          throw error;
        } finally {
          checking--;
        }
      },
      close() {
        if (closed) return;
        closed = true;
        if (--shared.refs === 0 && !shared.depth) shared.close?.();
      },
    };
  } catch (error) {
    throw error instanceof ForgeFailure ? error : unsafe();
  }
}

function begin(db: Connection, hooks: Hooks): void {
  db.exec(`PRAGMA busy_timeout=${noWait ? 0 : (hooks.busyTimeout ?? 5000)}`);
  hooks.step?.("begin");
  try {
    db.exec("BEGIN IMMEDIATE");
  } catch (cause) {
    const error = cause as {
      code?: string;
      errcode?: number;
      errno?: number;
    } | null;
    if (
      error?.code === "SQLITE_BUSY" ||
      error?.errcode === 5 ||
      error?.errno === 5
    )
      throw refusal(contention, "safe");
    throw unsafe();
  }
}

function synchronous(check: () => void): void {
  const result: unknown = check();
  if (
    result &&
    (typeof result === "object" || typeof result === "function") &&
    "then" in result
  ) {
    if (result instanceof Promise) void result.catch(() => {});
    throw new Error("Authority check must be synchronous");
  }
}
