import { dirname, join } from "node:path";
import { closeSync, existsSync } from "node:fs";
import { projectWrite } from "./cloud-profile.ts";
import { readProjectManifest } from "./project-manifest.ts";
import { StateOwner } from "../core/state/index.ts";
import {
  createSqliteStore,
  openDeviceRecordStore,
} from "../adapters/store-sqlite/index.ts";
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
} from "../adapters/store-sqlite/file-ops.ts";
import type { OwnedHandle } from "../ports/lifetime.ts";
import type { SqlDatabase, StorePort } from "../ports/store.ts";
import { refuse } from "../core/trust/index.ts";
import { ForgeFailure } from "../contract/failure.ts";
import type { Unavailable } from "../generated/types.ts";

let security: PrivateFileGuard | undefined;
function storeSecurity(): PrivateFileGuard | undefined {
  if (process.platform === "win32")
    security ??= privateFileGuard(windowsPrivateFiles());
  return security;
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

export interface ExpectedStore {
  readonly file: SqlDatabase["identity"];
  readonly id: string | undefined;
}
interface Entry {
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
  readonly #entries = new Map<boolean, Entry>();
  readonly #queue = new Set<() => void>();
  #closed = false;
  #deviceRecords = false;
  #verified: ExpectedStore | undefined;
  constructor(
    path: string,
    store: StorePort = sqliteStore,
    directories?: DirectoryCreatePort,
    missing?: (write: boolean, signal?: AbortSignal) => Promise<void>,
    projectRoot?: string,
    beforeWrite?: () => void,
    expected?: ExpectedStore,
  ) {
    this.#path = path;
    this.#projectRoot = projectRoot;
    this.#store = store;
    this.#directories = directories;
    this.#missing = missing;
    this.#beforeWrite = beforeWrite;
    this.#verified = expected;
  }
  static deviceRecords(root: string): LocalState {
    const state = new LocalState(join(root, "records.sqlite"));
    state.#deviceRecords = true;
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
        removeDurable(directory, { recursive: true }, files);
        throw error;
      }
    });
    try {
      let result: T;
      try {
        result = await initialize(pending.state);
      } finally {
        await pending.state.close();
      }
      signal?.throwIfAborted();
      this.#beforeWrite?.();
      try {
        linkDurable(pending.path, this.#path, pending.files);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST")
          this.#alreadyExists();
        throw error;
      }
      return result;
    } finally {
      removeDurable(pending.directory, { recursive: true }, pending.files);
    }
  }
  async #entry(
    write: boolean,
    signal?: AbortSignal,
    expected = this.#verified,
  ): Promise<Entry | undefined> {
    if (this.#closed) refuse("UNAVAILABLE", "State lifetime is closed");
    if (write) this.#beforeWrite?.();
    this.#resolveProjectPath();
    const current =
      this.#entries.get(true) ??
      (!write ? this.#entries.get(false) : undefined);
    if (current) return current;
    let result: Awaited<ReturnType<StorePort["open"]>> | undefined;
    if (this.#deviceRecords) {
      result = await openDeviceRecordStore(this.#path, !write, storeSecurity);
      if (!result) return undefined;
    } else {
      if (!existsSync(this.#path)) {
        await this.#missing?.(write, signal);
        signal?.throwIfAborted();
        if (!write) return undefined;
        this.#beforeWrite?.();
      }
      if (write) ensurePrivateDirectory(dirname(this.#path), this.#directories);
      result = await this.#store.open({
        path: this.#path,
        readOnly: !write,
        expected: expected?.file,
        verify:
          this.#projectRoot === undefined
            ? undefined
            : (database) => {
                const record = new StateOwner(database, { now: Date.now }).get(
                  "forge/core-project",
                  "identity",
                )?.value as { id?: string; projectId?: string } | undefined;
                const manifest = readProjectManifest(this.#projectRoot!);
                if (
                  write &&
                  record?.projectId &&
                  manifest &&
                  record.projectId !== manifest.id
                )
                  refuse("PROJECT_ID_CONFLICT", "Store and manifest disagree");
                if (expected && record?.id !== expected.id)
                  refuse(
                    "UNAVAILABLE",
                    "Store identity changed; reopen required",
                  );
                this.#verified = { file: database.identity, id: record?.id };
              },
        commit:
          this.#projectRoot === undefined
            ? undefined
            : (body) =>
                projectWrite(this.#projectRoot!, () => {
                  this.#beforeWrite?.();
                  return body();
                }),
      });
    }
    if (!result.ok)
      throw new StateUnavailable({
        ...result.unavailable,
        reason: this.#projectRoot
          ? `Project ${this.#projectRoot}: ${result.unavailable.reason}`
          : result.unavailable.reason,
      });
    try {
      const families = write
        ? (await import("../blocks/work/state-families.ts"))
            .localEvidenceFamilies
        : [];
      signal?.throwIfAborted();
      const clock = { now: () => Date.now() };
      const owner = new StateOwner(result.handle.value, clock, families);
      if (write) owner.initialize();
      let finish!: () => void;
      const drained = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const entry: Entry = {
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
  open(write: boolean, signal?: AbortSignal): Promise<StateOwner | undefined> {
    return this.#serial(signal, async () => {
      const entry = await this.#entry(write, signal);
      if (entry && !entry.pinned) {
        entry.pinned = true;
        entry.refs++;
      }
      return entry?.owner;
    });
  }
  acquire(
    write: boolean,
    signal?: AbortSignal,
  ): Promise<OwnedHandle<StateOwner | undefined>> {
    return this.#serial(signal, async () => {
      const entry = await this.#entry(write, signal);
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
      entry.finish();
    }
  }
  get current(): StateOwner | undefined {
    return (this.#entries.get(true) ?? this.#entries.get(false))?.owner;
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
