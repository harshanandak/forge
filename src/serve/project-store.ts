import { join } from "node:path";
import type { SqlDatabase } from "../ports/store.ts";
import { fail } from "./errors.ts";
import type { Registry } from "./registry.ts";
import { isServeProjectName } from "./project-name.ts";

export type OpenProjectDatabase = (path: string) => Promise<SqlDatabase>;
export type OpenExistingProjectDatabase = (
  path: string,
) => Promise<SqlDatabase | undefined>;
export type CloseProjectDatabase = (db: SqlDatabase) => Promise<void> | void;

export interface ProjectHandle {
  readonly projectId: string;
  readonly path: string;
  readonly db: SqlDatabase;
  readonly seal: string;
}

export class ProjectStore {
  readonly #registry: Registry;
  readonly #open: OpenProjectDatabase;
  readonly #openExisting: OpenExistingProjectDatabase | undefined;
  readonly #closeDb: CloseProjectDatabase | undefined;
  readonly #dataDir: string;
  readonly #handles = new Map<string, Promise<ProjectHandle | undefined>>();
  readonly #walReady = new WeakSet<ProjectHandle>();
  #closing = false;
  #closePromise: Promise<void> | undefined;

  constructor(
    registry: Registry,
    dataDir: string,
    open: OpenProjectDatabase,
    closeDb?: CloseProjectDatabase,
    openExisting?: OpenExistingProjectDatabase,
  ) {
    this.#registry = registry;
    this.#dataDir = dataDir;
    this.#open = open;
    this.#closeDb = closeDb;
    this.#openExisting = openExisting;
  }

  pathFor(projectId: string): string {
    if (
      !isServeProjectName(projectId) ||
      projectId.includes("/") ||
      projectId.includes("..")
    )
      throw fail("INPUT_INVALID", "project must be a valid project name");
    return join(this.#dataDir, `${projectId}.sqlite`);
  }

  async #closeDatabase(db: SqlDatabase): Promise<void> {
    if (this.#closeDb !== undefined) {
      await this.#closeDb(db);
      return;
    }
    (db as unknown as { close?: () => void }).close?.();
  }

  ensureWal(handle: ProjectHandle): void {
    if (this.#walReady.has(handle)) return;
    handle.db.exec("PRAGMA journal_mode=WAL");
    this.#walReady.add(handle);
  }

  openExisting(projectId: string): Promise<ProjectHandle | undefined> {
    return this.#openHandle(projectId, false);
  }

  async open(projectId: string): Promise<ProjectHandle> {
    return (await this.#openHandle(projectId, true))!;
  }

  async #openHandle(
    projectId: string,
    create: boolean,
  ): Promise<ProjectHandle | undefined> {
    if (!isServeProjectName(projectId))
      throw fail("INPUT_INVALID", "project must be a valid project name");
    if (this.#closing) throw fail("UNAVAILABLE", "Serve is shutting down");
    const cached = this.#handles.get(projectId);
    if (cached !== undefined) {
      const existing = await cached;
      if (existing !== undefined) {
        if (create) this.ensureWal(existing);
        return existing;
      }
      if (!create) return undefined;
      if (this.#handles.get(projectId) === cached)
        this.#handles.delete(projectId);
      return this.#openHandle(projectId, true);
    }
    const record = this.#registry.project(projectId);
    if (record === undefined) throw fail("NOT_FOUND", "No such project");
    const path = record.path === "" ? this.pathFor(projectId) : record.path;
    const pending = (async (): Promise<ProjectHandle | undefined> => {
      const db =
        !create && this.#openExisting !== undefined
          ? await this.#openExisting(path)
          : await this.#open(path);
      if (db === undefined) return undefined;
      try {
        const handle: ProjectHandle = {
          projectId,
          path,
          db,
          seal: this.#registry.sealFor(projectId),
        };
        if (create) this.ensureWal(handle);
        return handle;
      } catch (error) {
        try {
          await this.#closeDatabase(db);
        } catch (closeError) {
          void closeError;
        }
        throw error;
      }
    })();
    this.#handles.set(projectId, pending);
    try {
      const handle = await pending;
      if (handle === undefined && this.#handles.get(projectId) === pending)
        this.#handles.delete(projectId);
      return handle;
    } catch (error) {
      if (this.#handles.get(projectId) === pending)
        this.#handles.delete(projectId);
      throw error;
    }
  }

  checkpoint(handle: ProjectHandle): void {
    handle.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  closeAll(): Promise<void> {
    this.#closePromise ??= this.#closeAll().catch((error: unknown) => {
      this.#closePromise = undefined;
      throw error;
    });
    return this.#closePromise;
  }

  async #closeAll(): Promise<void> {
    this.#closing = true;
    const pending = [...this.#handles.entries()];
    const handles = await Promise.allSettled(
      pending.map(([, promise]) => promise),
    );
    const errors: unknown[] = [];
    for (const [index, entry] of pending.entries()) {
      const settled = handles[index]!;
      if (settled.status !== "fulfilled" || settled.value === undefined) {
        if (this.#handles.get(entry[0]) === entry[1])
          this.#handles.delete(entry[0]);
        continue;
      }
      let failed = false;
      try {
        this.checkpoint(settled.value);
      } catch (error) {
        failed = true;
        errors.push(error);
      }
      try {
        await this.#closeDatabase(settled.value.db);
      } catch (error) {
        failed = true;
        errors.push(error);
      }
      if (!failed && this.#handles.get(entry[0]) === entry[1])
        this.#handles.delete(entry[0]);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1)
      throw new AggregateError(errors, "Failed to close project databases");
  }
}
