import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import type { SqlDatabase } from "../ports/store.ts";
import { fail } from "./errors.ts";
import { isServeProjectName } from "./project-name.ts";

export const sha256Hex = (value: string): string =>
  createHash("sha256").update(value, "utf8").digest("hex");

export const hashEqual = (left: string, right: string): boolean => {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
};

export const randomToken = (prefix: string): string =>
  `${prefix}${randomBytes(32).toString("base64url")}`;

const isConstraintError = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return (
    (typeof code === "string" && code.includes("SQLITE_CONSTRAINT")) ||
    /unique constraint|constraint failed/i.test(error.message)
  );
};

const comparablePath = (path: string): string =>
  process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);

export interface ProjectRecord {
  readonly projectId: string;
  readonly path: string;
  readonly createdAt: number;
}

const SUPPORTED_READER_VERSION = 3;

export function requireCompatibleReader(
  db: SqlDatabase,
  supported: number = SUPPORTED_READER_VERSION,
): void {
  if (
    !db.get(
      "SELECT 1 FROM sqlite_schema WHERE name='serve_meta' COLLATE NOCASE",
    )
  )
    return;
  const row = db.get(
    "SELECT value, length(CAST(value AS BLOB)) AS bytes FROM serve_meta WHERE key='min_reader_version'",
  );
  if (!row) return;
  const value = row.value;
  if (
    typeof value !== "string" ||
    !/^[1-9][0-9]*$/.test(value) ||
    Number(row.bytes) !== value.length
  )
    throw fail(
      "UNAVAILABLE",
      "The minimum reader version in this data folder is not valid.",
    );
  if (Number(value) > Math.min(supported, SUPPORTED_READER_VERSION))
    throw fail(
      "UNAVAILABLE",
      "This Serve data directory requires a newer Forge. Upgrade Forge before opening it.",
    );
}

export class Registry {
  readonly #db: SqlDatabase;

  constructor(db: SqlDatabase) {
    requireCompatibleReader(db);
    this.#db = db;
    db.exec(
      "CREATE TABLE IF NOT EXISTS serve_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    );
    db.exec(
      "CREATE TABLE IF NOT EXISTS serve_projects (project_id TEXT PRIMARY KEY, path TEXT NOT NULL, created_at INTEGER NOT NULL)",
    );
    db.exec(
      "CREATE TABLE IF NOT EXISTS serve_seals (project_id TEXT PRIMARY KEY, seal TEXT NOT NULL)",
    );
  }

  get approvalRequired(): boolean {
    return (
      this.#db.get("SELECT value FROM serve_meta WHERE key='device_policy'")
        ?.value === "on"
    );
  }

  setDevicePolicy(mode: string): void {
    this.#db.transaction(() => {
      if (mode === "on")
        this.#db.run(
          "INSERT OR REPLACE INTO serve_meta VALUES ('min_reader_version','3')",
        );
      this.#db.run(
        "INSERT OR REPLACE INTO serve_meta VALUES ('device_policy',?)",
        [mode],
      );
    });
  }

  get initialized(): boolean {
    return (
      this.#db.get("SELECT value FROM serve_meta WHERE key='admin_hash'")
        ?.value !== undefined
    );
  }

  init(adminToken?: string): string {
    if (this.initialized)
      throw fail("INPUT_CONFLICT", "Serve registry is already initialized");
    const token = adminToken ?? randomToken("forge_admin_");
    try {
      this.#db.run(
        "INSERT INTO serve_meta (key, value) VALUES ('admin_hash', ?)",
        [sha256Hex(token)],
      );
    } catch (error) {
      if (isConstraintError(error))
        throw fail("INPUT_CONFLICT", "Serve registry is already initialized");
      throw error;
    }
    return token;
  }

  isAdmin(presented: string | undefined): boolean {
    if (presented === undefined) return false;
    const stored = this.#db.get(
      "SELECT value FROM serve_meta WHERE key='admin_hash'",
    )?.value;
    if (typeof stored !== "string") return false;
    return hashEqual(sha256Hex(presented), stored);
  }

  register(projectId: string, path: string, now: number): ProjectRecord {
    if (
      !isServeProjectName(projectId) ||
      projectId.includes("/") ||
      projectId.includes("..")
    )
      throw fail("INPUT_INVALID", "project must be a valid project name");
    if (path === "" || path.includes("\0"))
      throw fail("INPUT_INVALID", "path must be a non-empty string");
    const existing = this.project(projectId);
    if (existing !== undefined)
      throw fail("INPUT_CONFLICT", "Project is already registered");
    try {
      this.#db.transaction(() => {
        const wanted = comparablePath(path);
        if (
          this.projects().some(
            (other) =>
              other.projectId !== projectId &&
              comparablePath(other.path) === wanted,
          )
        )
          throw fail("INPUT_CONFLICT", "Path is already registered");
        this.#db.run(
          "INSERT INTO serve_projects (project_id, path, created_at) VALUES (?, ?, ?)",
          [projectId, path, now],
        );
        this.#db.run(
          "INSERT INTO serve_seals (project_id, seal) VALUES (?, ?)",
          [projectId, randomBytes(32).toString("base64url")],
        );
      });
    } catch (error) {
      if (isConstraintError(error))
        throw fail("INPUT_CONFLICT", "Project is already registered");
      throw error;
    }
    return { projectId, path, createdAt: now };
  }

  project(projectId: string): ProjectRecord | undefined {
    const row = this.#db.get(
      "SELECT path, created_at FROM serve_projects WHERE project_id=?",
      [projectId],
    );
    return row === undefined
      ? undefined
      : {
          projectId,
          path: String(row.path),
          createdAt: Number(row.created_at),
        };
  }

  projects(): readonly ProjectRecord[] {
    return this.#db
      .all(
        "SELECT project_id, path, created_at FROM serve_projects ORDER BY project_id",
      )
      .map((row) => ({
        projectId: String(row.project_id),
        path: String(row.path),
        createdAt: Number(row.created_at),
      }));
  }

  existingSeal(projectId: string): string | undefined {
    const row = this.#db.get(
      "SELECT seal FROM serve_seals WHERE project_id=?",
      [projectId],
    );
    return row === undefined ? undefined : String(row.seal);
  }

  sealFor(projectId: string): string {
    const existing = this.existingSeal(projectId);
    if (existing !== undefined) return existing;
    const seal = randomBytes(32).toString("base64url");
    this.#db.run("INSERT INTO serve_seals (project_id, seal) VALUES (?, ?)", [
      projectId,
      seal,
    ]);
    return seal;
  }
}
