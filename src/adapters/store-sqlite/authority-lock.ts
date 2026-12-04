import { dirname } from "node:path";
import { ForgeFailure } from "../../contract/failure.ts";
import { classifyFilesystem } from "../../core/state/fs-class.ts";
import {
  authorityFile,
  ensurePrivateDirectory,
  type AuthorityPin,
} from "./file-ops.ts";
import { probeFilesystem, type FilesystemProbe } from "./filesystem.ts";
import type { StoreGuardExit } from "../../ports/store.ts";
import { loadBinding, sqliteIdentityError } from "./index.ts";

export interface AuthorityLock {
  enter(check: () => void): StoreGuardExit;
  close(): void;
}

interface Hooks {
  readonly scope?: "device-trust";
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
  pin?: AuthorityPin;
  close?: (retainPin?: boolean) => void;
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
export async function openAuthorityLock(
  root: string,
  hooks: Hooks = {},
): Promise<AuthorityLock> {
  const deviceTrust = hooks.scope === "device-trust";
  const scope = deviceTrust ? "device trust" : "project";
  const name = deviceTrust ? "trust.authority.lock" : ".forge/authority.lock";
  const unsafe = () =>
    refusal(
      `The ${scope} write-authority lock is unsafe. Keep ${name} at its original path.`,
    );
  const poisoned = () =>
    refusal(
      `The ${scope} write-authority lock could not be released. Restart Forge.`,
    );
  const contention = deviceTrust
    ? "Another Forge process is writing to the device trust store; try again."
    : "Another Forge process is changing this project's write authority; try again.";
  const connect = await loadBinding();
  try {
    const file = authorityFile(root, name);
    const { path, key } = file;
    const parent = dirname(path);
    if (
      (paths.get(key) ?? path) !== path ||
      classifyFilesystem({
        path: parent,
        platform: process.platform,
        ...probeFilesystem(file.probePath, hooks.filesystem),
      }).risk === "refuse"
    )
      throw unsafe();
    const previous = locks.get(path);
    if (previous?.poisoned) throw poisoned();
    if (!file.identity() && !previous) {
      ensurePrivateDirectory(parent);
      hooks.step?.("create");
      try {
        file.create();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    const current = file.identity();
    if (!current || (previous && previous.identity !== current)) throw unsafe();
    const shared: Shared = previous ?? { identity: current, refs: 0, depth: 0 };
    locks.set(path, shared);
    paths.set(key, path);

    const matches = () => shared.pin?.matches(current) === true;
    const verify = () => {
      if (!matches()) throw unsafe();
    };
    const connection = () => {
      if (shared.db) return shared.db;
      const retainedPin = shared.pin;
      const pin = retainedPin ?? file.pin();
      let db: Connection | undefined;
      shared.close = (retainPin = false) => {
        const closing = db;
        db = undefined;
        delete shared.db;
        if (!retainPin) {
          delete shared.pin;
          delete shared.close;
        }
        try {
          closing?.close();
          if (!retainPin) pin.close();
          if (closing) hooks.step?.("close");
          if (!retainPin) hooks.step?.("unpin");
        } catch {
          shared.poisoned = true;
        }
      };
      try {
        shared.pin = pin;
        if (!retainedPin) hooks.step?.("pin");
        verify();
        db = connect(path, false);
        db.exec("PRAGMA journal_mode=MEMORY");
        verify();
        return (shared.db = db);
      } catch (error) {
        shared.close(Boolean(retainedPin));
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
            hooks.step?.("begin");
            if (attempt) {
              if (shared.pin) verify();
              if (!shared.db) db = openConnection();
            }
            if (begin(db, hooks, matches, unsafe, contention)) {
              if (matches()) break;
              rollback();
            } else {
              shared.close?.(true);
            }
            if (shared.poisoned) throw poisoned();
            if (attempt) throw unsafe();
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

function begin(
  db: Connection,
  hooks: Hooks,
  matches: () => boolean,
  unsafe: () => ForgeFailure,
  contention: string,
): boolean {
  try {
    db.exec(`PRAGMA busy_timeout=${noWait ? 0 : (hooks.busyTimeout ?? 5000)}`);
    db.exec("BEGIN IMMEDIATE");
    return true;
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
    if (sqliteIdentityError(cause, !matches()) !== cause) return false;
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
