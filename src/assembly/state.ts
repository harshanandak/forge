import { basename, dirname, join } from "node:path";
import { closeSync, existsSync } from "node:fs";
import { StateOwner } from "../core/state/index.ts";
import { assertStoreSchema } from "../core/state/migrations.ts";
import {
  createSqliteStore,
  holdPrivateDeviceRoot,
  openDeviceRecordStore,
  type PrivateDeviceRoot,
} from "../adapters/store-sqlite/index.ts";
import {
  openAuthorityLock,
  openDeviceTrustReadGuard,
  type AuthorityLock,
} from "../adapters/store-sqlite/authority-lock.ts";
import { resolveIn } from "../adapters/fs/index.ts";
import {
  entryIdentity,
  errorCode,
  sameFile,
} from "../adapters/fs/durable-io.ts";
import { windowsPrivateFiles } from "../adapters/process/windows-acl.ts";
import {
  privateFileGuard,
  type PrivateFileGuard,
} from "../adapters/store-sqlite/private-files.ts";
import {
  ensurePrivateDirectory,
  createPrivateFile,
  securedFileOps,
  makePrivateTempDirectory,
  removeDurable,
  linkDurable,
  type DirectoryCreatePort,
} from "../adapters/store-sqlite/file-ops.ts";
import type { OwnedHandle } from "../ports/lifetime.ts";
import type { SqlDatabase, StoreGuardExit, StorePort } from "../ports/store.ts";
import { refuse } from "../core/trust/index.ts";
import { ForgeFailure } from "../contract/failure.ts";
import type { Unavailable } from "../generated/types.ts";

let security: PrivateFileGuard | undefined;
let deviceSecurity: PrivateFileGuard | undefined;
let strictDeviceSecurity: PrivateFileGuard | undefined;
function storeSecurity(): PrivateFileGuard | undefined {
  if (process.platform === "win32")
    security ??= privateFileGuard(windowsPrivateFiles());
  return security;
}
function deviceStoreSecurity(
  verifyOnly: boolean,
): PrivateFileGuard | undefined {
  if (process.platform !== "win32") return undefined;
  if (verifyOnly)
    return (strictDeviceSecurity ??= privateFileGuard(windowsPrivateFiles(), {
      requireOwner: "device",
      verifyOnly: true,
    }));
  return (deviceSecurity ??= privateFileGuard(windowsPrivateFiles(), {
    requireOwner: "device",
  }));
}

export function warmFileSecurity(): boolean {
  try {
    storeSecurity();
    deviceStoreSecurity(false);
    deviceStoreSecurity(true);
    return true;
  } catch {
    return false;
  }
}
export function openPrivateDeviceRoot(path: string): PrivateDeviceRoot {
  return holdPrivateDeviceRoot(path, deviceStoreSecurity(true));
}
const sqliteStore: StorePort = {
  open(options) {
    const security = storeSecurity();
    return createSqliteStore(process.cwd(), security ? { security } : {}).open(
      options,
    );
  },
};

export class StateUnavailable extends ForgeFailure {
  readonly unavailable: Unavailable;
  constructor(unavailable: Unavailable) {
    super({
      code: "UNAVAILABLE",
      message: unavailable.reason.includes("Private ACL")
        ? unavailable.reason
        : `${unavailable.reason}; ${unavailable.remedy}`,
      retry: "never",
    });
    this.unavailable = unavailable;
  }
}

interface Entry {
  readonly authority: AuthorityLock | undefined;
  readonly handle: OwnedHandle<SqlDatabase>;
  readonly owner: StateOwner;
  readonly write: boolean;
  readonly drained: Promise<void>;
  finish(): void;
  refs: number;
  pinned: boolean;
}
/** Separate modes and invocation leases keep promotion from closing a live reader. */
export class LocalState {
  #path: string;
  readonly #projectRoot: string | undefined;
  readonly #store: StorePort;
  readonly #directories: DirectoryCreatePort | undefined;
  readonly #missing:
    ((write: boolean, signal?: AbortSignal) => Promise<void>) | undefined;
  readonly #beforeWrite: (() => void) | undefined;
  readonly #verifyOwner: ((owner: StateOwner) => void) | undefined;
  readonly #entries = new Map<boolean, Entry>();
  readonly #queue = new Set<() => void>();
  #closed = false;
  #deviceRecords = false;
  #strictDeviceRead = false;
  #initializing = false;
  readonly #authority: (() => Promise<AuthorityLock>) | undefined;
  #readAuthority: (() => Promise<() => StoreGuardExit>) | undefined;
  constructor(
    path: string,
    store: StorePort = sqliteStore,
    directories?: DirectoryCreatePort,
    missing?: (write: boolean, signal?: AbortSignal) => Promise<void>,
    projectRoot?: string,
    beforeWrite?: () => void,
    verifyOwner?: (owner: StateOwner) => void,
    authority?: () => Promise<AuthorityLock>,
  ) {
    this.#path = path;
    this.#projectRoot = projectRoot;
    this.#store = store;
    this.#directories = directories;
    this.#missing = missing;
    this.#beforeWrite = beforeWrite;
    this.#verifyOwner = verifyOwner;
    this.#authority = authority;
  }
  static deviceRecords(root: string, strictRead = false): LocalState {
    const state = new LocalState(join(root, "records.sqlite"));
    state.#deviceRecords = true;
    state.#strictDeviceRead = strictRead;
    return state;
  }
  static deviceTrust(root: string): LocalState {
    const state = new LocalState(
      join(root, "trust.sqlite"),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => {
        if (!existsSync(root)) ensurePrivateDirectory(root);
        return openAuthorityLock(root, { scope: "device-trust" });
      },
    );
    state.#readAuthority = () => openDeviceTrustReadGuard(root);
    return state;
  }
  #resolveProjectPath(): void {
    try {
      if (this.#projectRoot !== undefined)
        this.#path = resolveIn(
          this.#projectRoot,
          ".forge/state.sqlite",
          "refuse",
        );
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      refuse("INTERNAL", error.message);
    }
  }
  async #serial<T>(
    signal: AbortSignal | undefined,
    work: () => T | Promise<T>,
  ): Promise<T> {
    signal?.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const abort = () => {
      if (this.#queue.values().next().value !== resolve)
        this.#queue.delete(resolve);
      reject(signal?.reason);
    };
    this.#queue.add(resolve);
    if (this.#queue.size === 1) resolve();
    else signal?.addEventListener("abort", abort, { once: true });
    try {
      await promise;
      signal?.throwIfAborted();
      return await work();
    } finally {
      signal?.removeEventListener("abort", abort);
      if (this.#queue.delete(resolve)) this.#queue.values().next().value?.();
    }
  }
  #alreadyExists(): never {
    refuse(
      "INPUT_CONFLICT",
      `Forge store already exists at ${this.#path}. Fix: keep the existing store, or restore a backup instead.`,
    );
  }
  /** Read-only preflight before asking for consent; create rechecks after approval. */
  validateCreate(): void {
    if (this.#closed) refuse("UNAVAILABLE", "State lifetime is closed");
    this.#resolveProjectPath();
    if (existsSync(this.#path)) this.#alreadyExists();
  }
  /** Initialize privately, then publish exclusively; failed recovery never unlinks a public store. */
  async create<T>(
    initialize: (staged: LocalState) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const pending = await this.#serial(signal, () => {
      this.validateCreate();
      this.#beforeWrite?.();
      const security = storeSecurity();
      const files = security ? securedFileOps(security) : undefined;
      ensurePrivateDirectory(dirname(this.#path), this.#directories);
      if (existsSync(this.#path)) this.#alreadyExists();
      const directory = makePrivateTempDirectory(
        `${this.#path}.reinit-`,
        files,
      );
      const path = join(directory, "state.sqlite");
      try {
        closeSync(createPrivateFile(path, "wx", files));
        return {
          directory,
          path,
          files,
          state: new LocalState(
            path,
            this.#store,
            this.#directories,
            undefined,
            undefined,
            this.#beforeWrite,
          ),
        };
      } catch (error) {
        removeDurable(directory, { recursive: true }, files, error);
        throw error;
      }
    });
    let result: T;
    let retained = false;
    try {
      pending.state.#initializing = true;
      try {
        result = await initialize(pending.state);
      } finally {
        await pending.state.close();
      }
      const authority = await this.#authority?.();
      using _authority = { [Symbol.dispose]: () => authority?.close() };
      signal?.throwIfAborted();
      const exit = authority?.enter(() => this.#beforeWrite?.());
      using _section = { [Symbol.dispose]: () => exit?.() };
      if (!authority) this.#beforeWrite?.();
      try {
        exit?.verify?.();
        linkDurable(pending.path, this.#path, pending.files);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST")
          this.#alreadyExists();
        throw error;
      }
      try {
        removeDurable(pending.path, undefined, pending.files);
      } catch (error) {
        const staged = entryIdentity(pending.path);
        const published = entryIdentity(this.#path);
        if (staged && published && sameFile(staged, published))
          try {
            removeDurable(this.#path, undefined, pending.files);
          } catch (rollback) {
            retained = entryIdentity(this.#path) !== undefined;
            if (retained)
              refuse(
                "INTERNAL",
                `The new Forge store was published, but its staged copy could not be removed (${errorCode(error) ?? "unknown error"}) and the store could not be taken back (${errorCode(rollback) ?? "unknown error"}). Fix: delete the folder ${basename(pending.directory)} next to the store.`,
              );
          }
        if (staged) throw error;
      }
    } catch (error) {
      if (!retained)
        removeDurable(
          pending.directory,
          { recursive: true },
          pending.files,
          error,
        );
      throw error;
    }
    try {
      removeDurable(pending.directory, { recursive: true }, pending.files);
    } catch {
      return result;
    }
    return result;
  }
  async #entry(
    write: boolean,
    signal?: AbortSignal,
    requireExisting = false,
    busyTimeoutMs?: number,
  ): Promise<Entry | undefined> {
    if (this.#closed) refuse("UNAVAILABLE", "State lifetime is closed");
    if (write) this.#beforeWrite?.();
    this.#resolveProjectPath();
    const current =
      (write || !this.#readAuthority ? this.#entries.get(true) : undefined) ??
      (!write ? this.#entries.get(false) : undefined);
    if (current) return current;
    const readGuard = write ? undefined : await this.#readAuthority?.();
    let exists = false;
    if (!this.#deviceRecords) {
      const exit = readGuard?.();
      using _section = { [Symbol.dispose]: () => exit?.() };
      exists = existsSync(this.#path);
      exit?.verify?.();
      if (!exists && requireExisting) return undefined;
    }
    if (!this.#deviceRecords && !exists) {
      await this.#missing?.(write, signal);
      signal?.throwIfAborted();
      if (!write) return undefined;
      this.#beforeWrite?.();
    }
    const authority = write ? await this.#authority?.() : undefined;
    try {
      signal?.throwIfAborted();
      const guard = authority
        ? () => authority.enter(() => this.#beforeWrite?.())
        : readGuard;
      return await this.#openEntry(
        write,
        exists || requireExisting,
        authority,
        guard,
        signal,
        busyTimeoutMs,
      );
    } finally {
      if (!this.#entries.has(write)) authority?.close();
    }
  }
  async #openEntry(
    write: boolean,
    existingOnly: boolean,
    authority: AuthorityLock | undefined,
    guard: (() => StoreGuardExit) | undefined,
    signal?: AbortSignal,
    busyTimeoutMs?: number,
  ): Promise<Entry | undefined> {
    let verifiedExisting = false;
    const clock = { now: () => Date.now() };
    let result: Awaited<ReturnType<StorePort["open"]>> | undefined;
    const pendingFamilies = write
      ? import("../blocks/work/state-families.ts")
      : undefined;
    if (pendingFamilies) void pendingFamilies.catch(() => undefined);
    if (this.#deviceRecords) {
      const strictRead = !write && this.#strictDeviceRead;
      result = await openDeviceRecordStore(
        this.#path,
        !write,
        () => deviceStoreSecurity(!write),
        strictRead,
        undefined,
        {},
        existingOnly,
        busyTimeoutMs,
      );
      if (!result) return undefined;
    } else {
      if (write) ensurePrivateDirectory(dirname(this.#path), this.#directories);
      result = await this.#store.open({
        path: this.#path,
        readOnly: !write,
        initializing: this.#initializing,
        existingOnly,
        ...(busyTimeoutMs === undefined ? {} : { busyTimeoutMs }),
        ...(guard && { guard }),
        verifyExisting: (db) => {
          assertStoreSchema(db, undefined, () =>
            this.#verifyOwner?.(new StateOwner(db, clock)),
          );
          this.#verifyOwner?.(new StateOwner(db, clock));
          verifiedExisting = true;
        },
      });
    }
    if (!result.ok && !this.#deviceRecords && !existsSync(this.#path))
      await this.#missing?.(write, signal);
    if (!result.ok)
      throw new StateUnavailable({
        ...result.unavailable,
        reason: this.#projectRoot
          ? `Project ${this.#projectRoot}: ${result.unavailable.reason}`
          : result.unavailable.reason,
      });
    try {
      const families = pendingFamilies
        ? (await pendingFamilies).localEvidenceFamilies
        : [];
      signal?.throwIfAborted();
      const owner = new StateOwner(result.handle.value, clock, families);
      if (write) owner.initialize([], false, verifiedExisting);
      let finish!: () => void;
      const drained = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const entry: Entry = {
        authority,
        handle: result.handle,
        owner,
        write,
        drained,
        finish,
        refs: 0,
        pinned: false,
      };
      this.#entries.set(write, entry);
      return entry;
    } catch (error) {
      await result.handle.close();
      throw error;
    }
  }
  /** Trust retains a pinned reader/writer for its synchronous admission checks. */
  open(
    write: boolean,
    signal?: AbortSignal,
    existingOnly = false,
    busyTimeoutMs?: number,
  ): Promise<StateOwner | undefined> {
    return this.#serial(signal, async () => {
      const entry = await this.#entry(
        write,
        signal,
        existingOnly,
        busyTimeoutMs,
      );
      if (entry && !entry.pinned) {
        entry.pinned = true;
        entry.refs++;
      }
      return entry?.owner;
    });
  }
  unpin(): Promise<void> {
    return this.#serial(undefined, async () => {
      for (const entry of [...this.#entries.values()])
        if (entry.pinned) {
          entry.pinned = false;
          await this.#release(entry);
        }
    });
  }
  acquire(
    write: boolean,
    signal?: AbortSignal,
    checkDeadline?: () => void,
    busyTimeoutMs?: number,
  ): Promise<OwnedHandle<StateOwner | undefined>> {
    return this.#serial(signal, async () => {
      checkDeadline?.();
      const entry = await this.#entry(write, signal, false, busyTimeoutMs);
      if (entry) entry.refs++;
      let closed = false;
      return {
        ownership: "owned",
        value: entry?.owner,
        close: () =>
          this.#serial(undefined, async () => {
            if (closed) return;
            closed = true;
            if (entry) await this.#release(entry);
          }),
      };
    });
  }
  async #release(entry: Entry): Promise<void> {
    if (--entry.refs !== 0) return;
    this.#entries.delete(entry.write);
    try {
      await entry.handle.close();
    } finally {
      entry.authority?.close();
      entry.finish();
    }
  }
  get current(): StateOwner | undefined {
    return (this.#entries.get(true) ?? this.#entries.get(false))?.owner;
  }
  get currentReader(): StateOwner | undefined {
    return (this.#entries.get(false) ?? this.#entries.get(true))?.owner;
  }
  async close(): Promise<void> {
    this.#closed = true;
    const draining = await this.#serial(undefined, async () => {
      const entries = [...this.#entries.values()];
      const outcomes = await Promise.allSettled(
        entries
          .filter((entry) => entry.pinned)
          .map(async (entry) => {
            entry.pinned = false;
            await this.#release(entry);
          }),
      );
      return { entries, outcomes };
    });
    await Promise.all(draining.entries.map((entry) => entry.drained));
    const errors = draining.outcomes.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
    if (errors.length) throw new AggregateError(errors, "State close failed");
  }
}
