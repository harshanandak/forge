import { requireWorkState } from "../registration.ts";
import { storeRoot } from "../adapters/store-sqlite/caller.ts";
import { basename, dirname, join } from "node:path";
import { closeSync, existsSync } from "node:fs";
import {
  StateOwner,
  type UpgradeStore,
  type UpgradeBackup,
} from "../core/state/index.ts";
import {
  assertStoreCompatible,
  assertStoreSchema,
  NewerStoreError,
  type StoreUpgrade,
} from "../core/state/migrations.ts";
import {
  createSqliteStore,
  StoreRestoringError,
  holdPrivateDeviceRoot,
  openDeviceRecordStore,
  recoverDevicePublication,
  type PrivateDeviceRoot,
} from "../adapters/store-sqlite/index.ts";
import {
  openAuthorityLock,
  openDeviceTrustReadGuard,
  type AuthorityLock,
} from "../adapters/store-sqlite/authority-lock.ts";
import { resolveIn } from "../adapters/fs/index.ts";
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
  type DirectorySyncPort,
} from "../adapters/store-sqlite/file-ops.ts";
import type { OwnedHandle } from "../ports/lifetime.ts";
import type { SqlDatabase, StoreGuardExit, StorePort } from "../ports/store.ts";
import { refuse } from "../core/trust/index.ts";
import { ForgeFailure } from "../contract/failure.ts";
import type { Unavailable, Warning } from "../generated/types.ts";

let security: PrivateFileGuard | undefined;
let strictSecurity: PrivateFileGuard | undefined;
let deviceSecurity: PrivateFileGuard | undefined;
let strictDeviceSecurity: PrivateFileGuard | undefined;
export function storeSecurity(): PrivateFileGuard | undefined {
  if (process.platform === "win32")
    security ??= privateFileGuard(windowsPrivateFiles());
  return security;
}
function verifyStoreSecurity(): PrivateFileGuard | undefined {
  if (process.platform === "win32")
    strictSecurity ??= privateFileGuard(windowsPrivateFiles(), {
      verifyOnly: true,
    });
  return strictSecurity;
}
export function deviceStoreSecurity(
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
    return createSqliteStore(storeRoot(), security ? { security } : {}).open(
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

function assertReadable(db: SqlDatabase, strict: boolean): void {
  try {
    if (strict) assertStoreSchema(db);
    else assertStoreCompatible(db);
  } catch (error) {
    if (error instanceof NewerStoreError) throw error;
    throw new StateUnavailable({
      kind: "unavailable",
      reason: "Forge's stored data opened, but could not be read",
      remedy: "Restore the store from a backup, then run the command again",
    });
  }
}

const upgradeDeferred = new Error("Store upgrade deferred");

export type UpgradeHandling = "skip" | ((warning: Warning) => void);

const PROJECT_BACKUPS = ".forge/state-backups";

function backUpStore(
  db: SqlDatabase,
  to: string,
  kind: string,
  projectRoot: string | undefined,
): UpgradeBackup {
  try {
    return (db as UpgradeStore).backupUpgrade(
      to,
      projectRoot === undefined
        ? undefined
        : resolveIn(projectRoot, PROJECT_BACKUPS, "refuse"),
    );
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    const reason =
      typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)
        ? ` (${code})`
        : "";
    const access =
      projectRoot === undefined
        ? "fix access to the device folder"
        : `make sure ${PROJECT_BACKUPS} is a plain, writable folder whose .gitignore, if it has one, contains * and no ! rule`;
    throw new ForgeFailure({
      code: "UNAVAILABLE",
      message: `This write must first upgrade the ${kind} store, but Forge could not back it up${reason}. Nothing was changed. Free some disk space or ${access}, then run the command again.`,
      retry: "safe",
    });
  }
}

function discardUnused(
  db: SqlDatabase,
  { to }: StoreUpgrade,
  backup: UpgradeBackup,
): void {
  try {
    if (!db.get("SELECT 1 FROM state_migrations WHERE id=?", [to]))
      backup.discard();
  } catch {
    return;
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
  readonly #registration:
    | ((signal?: AbortSignal) => Promise<(owner: StateOwner) => void>)
    | undefined;
  readonly #verifyOwner: ((owner: StateOwner) => void) | undefined;
  readonly #entries = new Map<boolean, Entry>();
  readonly #queue = new Set<() => void>();
  #closed = false;
  #deviceRecords = false;
  #strictDeviceRead = false;
  #requireSchema = false;
  #upgrade: UpgradeHandling | undefined;
  #initializing = false;
  readonly #authority: (() => Promise<AuthorityLock>) | undefined;
  #readAuthority: (() => Promise<() => StoreGuardExit>) | undefined;
  readonly #keepOutOfGit: (() => Promise<void>) | undefined;
  constructor(
    path: string,
    store: StorePort = sqliteStore,
    directories?: DirectoryCreatePort,
    missing?: (write: boolean, signal?: AbortSignal) => Promise<void>,
    projectRoot?: string,
    beforeWrite?: () => void,
    verifyOwner?: (owner: StateOwner) => void,
    authority?: () => Promise<AuthorityLock>,
    upgrade?: UpgradeHandling,
    keepOutOfGit?: () => Promise<void>,
    registration?: (
      signal?: AbortSignal,
    ) => Promise<(owner: StateOwner) => void>,
  ) {
    this.#path = path;
    this.#projectRoot = projectRoot;
    this.#store = store;
    this.#directories = directories;
    this.#missing = missing;
    this.#beforeWrite = beforeWrite;
    this.#verifyOwner = verifyOwner;
    this.#registration = registration;
    this.#authority = authority;
    this.#upgrade = upgrade;
    this.#keepOutOfGit = keepOutOfGit;
  }
  get storeDirectory(): string | undefined {
    return this.#path === ":memory:" ? undefined : dirname(this.#path);
  }
  static deviceRecords(
    root: string,
    strictRead = false,
    upgrade?: UpgradeHandling,
  ): LocalState {
    const state = new LocalState(join(root, "records.sqlite"));
    state.#deviceRecords = true;
    state.#strictDeviceRead = strictRead;
    state.#upgrade = upgrade;
    return state;
  }
  static inspectDevice(root: string, store: "records" | "trust"): LocalState {
    const state =
      store === "records"
        ? LocalState.deviceRecords(root, true)
        : LocalState.deviceTrust(root);
    state.#requireSchema = true;
    return state;
  }
  static deviceTrust(root: string, upgrade?: UpgradeHandling): LocalState {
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
      upgrade,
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
      return this.#stage();
    });
    if (!pending) this.#alreadyExists();
    return this.#publish(pending, initialize, true, signal);
  }
  async #initializeMissing(signal?: AbortSignal, busyTimeoutMs?: number) {
    const pending = this.#stage();
    if (pending)
      await this.#publish(
        pending,
        async (staged) => {
          await staged.open(true, signal, false, busyTimeoutMs);
        },
        false,
        signal,
      );
  }
  #stage() {
    const device = this.#deviceRecords || this.#readAuthority !== undefined;
    const security = device ? deviceStoreSecurity(false) : storeSecurity();
    const files = security
      ? securedFileOps(security, this.#directories)
      : this.#directories;
    ensurePrivateDirectory(dirname(this.#path), this.#directories);
    if (existsSync(this.#path)) return undefined;
    if (device) security?.directory(dirname(this.#path));
    const directory = makePrivateTempDirectory(`${this.#path}.reinit-`, files);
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
      removeDurable(directory, { recursive: true }, files);
      throw error;
    }
  }
  async #publish<T>(
    pending: {
      directory: string;
      path: string;
      state: LocalState;
      files: DirectorySyncPort | undefined;
    },
    initialize: (staged: LocalState) => Promise<T>,
    exclusive: boolean,
    signal?: AbortSignal,
  ): Promise<T> {
    let cleaned = false;

    try {
      let result: T;
      pending.state.#initializing = true;
      try {
        result = await initialize(pending.state);
      } finally {
        await pending.state.close();
      }
      await this.#keepOutOfGit?.();
      const authority = await this.#authority?.();
      using _authority = { [Symbol.dispose]: () => authority?.close() };
      signal?.throwIfAborted();
      const exit = authority?.enter(() => this.#beforeWrite?.());
      using _section = { [Symbol.dispose]: () => exit?.() };
      if (!authority) this.#beforeWrite?.();
      let syncFailed = false;
      const noteFailure = () => {
        syncFailed = true;
      };
      try {
        exit?.verify?.();
        if (existsSync(`${this.#path}.restore-lock`))
          throw new StoreRestoringError();
        linkDurable(pending.path, this.#path, pending.files, noteFailure);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (exclusive) this.#alreadyExists();
        return result;
      } finally {
        cleaned = true;
        removeDurable(
          pending.directory,
          { recursive: true },
          pending.files,
          undefined,
          noteFailure,
        );
      }
      if (syncFailed && typeof this.#upgrade === "function")
        this.#upgrade({
          code: "STORE_DURABILITY",
          message: `Forge created the ${this.#projectRoot ? "project" : "device"} store but could not sync its folder. A system crash could lose the store.`,
        });
      return result;
    } finally {
      if (!cleaned)
        removeDurable(pending.directory, { recursive: true }, pending.files);
    }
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
    let checkedUnderAuthority = false;
    let exists = false;
    if (!this.#deviceRecords) {
      const exit = readGuard?.();
      using _section = { [Symbol.dispose]: () => exit?.() };
      exists = existsSync(this.#path);
      exit?.verify?.();
      if (exists && exit && this.#readAuthority)
        this.#recoverPublication(false, exit, "device");
      else if (exists && !write && this.#projectRoot !== undefined)
        this.#recoverPublication(false, () => {}, "project");
      checkedUnderAuthority = exit?.verify !== undefined;
      if (!exists && requireExisting) return undefined;
    }
    if (!this.#deviceRecords && !exists) {
      await this.#missing?.(write, signal);
      signal?.throwIfAborted();
      if (!write) return undefined;
      if (this.#projectRoot === undefined) await this.#keepOutOfGit?.();
      this.#beforeWrite?.();
      if (this.#projectRoot !== undefined || this.#readAuthority) {
        await this.#initializeMissing(signal, busyTimeoutMs);
        exists = true;
      }
    }
    const authority = write ? await this.#authority?.() : undefined;
    try {
      signal?.throwIfAborted();
      const guard = authority
        ? () => authority.enter(() => this.#beforeWrite?.())
        : readGuard;
      if (exists && guard && !checkedUnderAuthority) {
        const exit = guard();
        using _publication = { [Symbol.dispose]: exit };
        exit.verify?.();
        if (write && (this.#readAuthority || this.#projectRoot !== undefined))
          this.#recoverPublication(
            true,
            exit,
            this.#readAuthority ? "device" : "project",
          );
      }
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
  #recoverPublication(
    write: boolean,
    exit: StoreGuardExit,
    kind: "device" | "project",
  ) {
    try {
      recoverDevicePublication(
        this.#path,
        write,
        kind === "project" ? verifyStoreSecurity() : deviceStoreSecurity(true),
        exit,
        kind,
        kind === "project" && write ? storeSecurity() : undefined,
      );
    } catch (error) {
      throw new StateUnavailable({
        kind: "unavailable",
        reason:
          kind === "project"
            ? "Project store publication could not be verified"
            : "Device trust store publication could not be verified",
        remedy:
          error instanceof Error && "remedy" in error
            ? String(error.remedy)
            : kind === "project"
              ? "Check private .forge directory permissions"
              : "Check private device directory permissions",
      });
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
    const checkRegistration =
      write && existingOnly
        ? await this.#registration?.(signal).catch((error: unknown) => {
            signal?.throwIfAborted();
            return () => {
              throw error;
            };
          })
        : undefined;
    let verifiedExisting = false;
    const clock = { now: () => Date.now() };
    let result: Awaited<ReturnType<StorePort["open"]>> | undefined;
    const families = write ? requireWorkState().localEvidenceFamilies : [];
    if (this.#deviceRecords) {
      const strictRead = !write && this.#strictDeviceRead;
      result = await openDeviceRecordStore(
        this.#path,
        !write,
        (verifyOnly) => deviceStoreSecurity(verifyOnly || !write),
        strictRead,
        undefined,
        {},
        existingOnly,
        busyTimeoutMs,
        async (path, verify) => {
          const creator = new LocalState(
            path,
            sqliteStore,
            undefined,
            undefined,
            undefined,
            verify,
            undefined,
            () => {
              verify();
              return openAuthorityLock(dirname(path), {
                scope: "device-records",
              });
            },
            this.#upgrade,
          );
          creator.#deviceRecords = true;
          await creator.#initializeMissing(signal, busyTimeoutMs);
        },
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
          const verify = () => {
            const owner = new StateOwner(db, clock);
            this.#verifyOwner?.(owner);
            checkRegistration?.(owner);
          };
          assertStoreSchema(db, undefined, verify);
          verify();
          verifiedExisting = true;
        },
      });
    }
    if (!result.ok && !this.#deviceRecords && !existsSync(this.#path))
      await this.#missing?.(write, signal);
    if (!result.ok) {
      const root = this.#projectRoot;
      if (!root) throw new StateUnavailable(result.unavailable);
      const local = (text: string) =>
        text.replaceAll(root, ".").replaceAll(root.replaceAll("\\", "/"), ".");
      throw new StateUnavailable({
        ...result.unavailable,
        reason: `Project ${basename(root)}: ${local(result.unavailable.reason)}`,
        remedy: local(result.unavailable.remedy),
      });
    }
    try {
      signal?.throwIfAborted();
      if (!write) assertReadable(result.handle.value, this.#requireSchema);
      const owner = new StateOwner(result.handle.value, clock, families);
      if (
        write &&
        this.#initialize(owner, result.handle.value, verifiedExisting)
      )
        await this.#keepOutOfGit?.();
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
      if (error === upgradeDeferred) return undefined;
      throw error;
    }
  }
  memorySnapshot(capture: (owner: StateOwner) => void): Record<string, string> {
    const {
      handle: { value: db },
      owner,
    } = this.#entries.get(true)!;
    const root = this.#projectRoot;
    const copy = backUpStore(db, "memory", root ? "project" : "device", root);
    capture(owner);
    const path = join(
      root ? join(root, PROJECT_BACKUPS) : dirname(this.#path),
      copy.name,
    );
    const store = this.#path;
    const code = [
      "const{DatabaseSync:D,backup}=require('node:sqlite')",
      "const check=path=>{const db=new D(path,{readOnly:true});db.exec('PRAGMA trusted_schema=OFF');db.prepare('SELECT 1 FROM state_records LIMIT 1').get();",
      "if(db.prepare('PRAGMA integrity_check').get().integrity_check==='ok')return db;throw Error('SQLite integrity check failed')}",
      "backup(check(process.argv[1]),process.argv[2]).then(()=>{check(process.argv[2]).close();console.log('Restored')})",
    ].join(";");
    const unsafe =
      process.platform === "win32" ? /[$`"%!\r\n]/ : /[$`"%\\!\r\n]/;
    const restore =
      unsafe.test(path) || unsafe.test(store)
        ? "Stop Forge. Use Node's SQLite backup API to restore snapshot.path to snapshot.store. Check integrity before and after restoring."
        : `node -e "${code}" "${path}" "${store}"`;
    return { path, store, restore };
  }
  #initialize(
    owner: StateOwner,
    db: SqlDatabase,
    verifiedExisting: boolean,
  ): boolean {
    const project = this.#projectRoot;
    const kind =
      project !== undefined
        ? "project"
        : this.#deviceRecords
          ? "device"
          : "trust";
    const done: { upgrade: StoreUpgrade; backup: UpgradeBackup }[] = [];
    try {
      owner.initialize([], false, verifiedExisting, (upgrade) => {
        if (this.#upgrade === "skip") throw upgradeDeferred;
        done.push({
          upgrade,
          backup: backUpStore(db, upgrade.to, kind, project),
        });
      });
    } catch (error) {
      for (const { upgrade, backup } of done)
        discardUnused(db, upgrade, backup);
      throw error;
    }
    const upgraded = done.length > 0;
    if (typeof this.#upgrade !== "function") return upgraded;
    for (const { upgrade, backup } of done)
      this.#upgrade({
        code: "STORE_UPGRADED",
        message: `Forge upgraded the ${kind} store from ${upgrade.from} to ${upgrade.to}. Older Forge builds can no longer write to it. The previous store is saved ${project === undefined ? `beside it as ${backup.name}` : `as ${PROJECT_BACKUPS}/${backup.name}`}.`,
      });
    return upgraded;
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
