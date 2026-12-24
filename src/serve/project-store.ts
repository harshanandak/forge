import { join } from "node:path";
import type { SqlDatabase } from "../ports/store.ts";
import { fail } from "./errors.ts";
import type { Registry } from "./registry.ts";
import { isServeProjectName } from "./project-name.ts";
import { switchToWal } from "./wal.ts";

export type OpenProjectDatabase = (path: string) => Promise<SqlDatabase>;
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
  readonly #closeDb: CloseProjectDatabase | undefined;
  readonly #dataDir: string;
  readonly #handles = new Map<string, Promise<ProjectHandle>>();
  #closing = false;
  #closePromise: Promise<void> | undefined;

  constructor(
    registry: Registry,
    dataDir: string,
    open: OpenProjectDatabase,
    closeDb?: CloseProjectDatabase,
  ) {
    this.#registry = registry;
    this.#dataDir = dataDir;
    this.#open = open;
    this.#closeDb = closeDb;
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

  async open(projectId: string): Promise<ProjectHandle> {
    if (!isServeProjectName(projectId))
      throw fail("INPUT_INVALID", "project must be a valid project name");
    if (this.#closing) throw fail("UNAVAILABLE", "Serve is shutting down");
    const cached = this.#handles.get(projectId);
    if (cached !== undefined) return cached;
    const record = this.#registry.project(projectId);
    if (record === undefined) throw fail("NOT_FOUND", "No such project");
    const pending = (async (): Promise<ProjectHandle> => {
      const path = record.path === "" ? this.pathFor(projectId) : record.path;
      const db = await this.#open(path);
      try {
        await switchToWal(db);
        return { projectId, path, db, seal: this.#registry.sealFor(projectId) };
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
      return await pending;
    } catch (error) {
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
      if (settled.status !== "fulfilled") {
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
