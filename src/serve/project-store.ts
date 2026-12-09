import { join } from "node:path";
import type { SqlDatabase } from "../ports/store.ts";
import { fail } from "./errors.ts";
import type { Registry } from "./registry.ts";
import { isProjectName } from "./router.ts";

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
      !isProjectName(projectId) ||
      projectId.includes("/") ||
      projectId.includes("..")
    )
      throw fail("INPUT_INVALID", "project must be a valid project name");
    return join(this.#dataDir, `${projectId}.sqlite`);
  }

  async open(projectId: string): Promise<ProjectHandle> {
    const cached = this.#handles.get(projectId);
    if (cached !== undefined) return cached;
    const record = this.#registry.project(projectId);
    if (record === undefined) throw fail("NOT_FOUND", "No such project");
    const pending = (async (): Promise<ProjectHandle> => {
      const path = record.path === "" ? this.pathFor(projectId) : record.path;
      const db = await this.#open(path);
      db.exec("PRAGMA journal_mode=WAL");
      return { projectId, path, db, seal: this.#registry.sealFor(projectId) };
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

  async closeAll(): Promise<void> {
    const pending = [...this.#handles.values()];
    this.#handles.clear();
    const handles = await Promise.allSettled(pending);
    for (const settled of handles) {
      if (settled.status !== "fulfilled") continue;
      this.checkpoint(settled.value);
      await this.#closeDb?.(settled.value.db);
    }
  }
}
