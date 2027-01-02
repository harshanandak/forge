import { createHash } from "node:crypto";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { nodeFallbackFiles } from "../../adapters/fs/durable-io.ts";
import {
  adoptPrivateFile,
  canonicalPath,
  copyRegularFileExact,
  directoryEntries,
  ensurePrivateDirectory,
  makePrivateTempDirectory,
  pathExists,
  pathIsDirectory,
  readFileBytes,
  removeDurable,
  removeEmptyDirectory,
  renameDurable,
  writePrivateFolder,
} from "../../adapters/store-sqlite/file-ops.ts";
import { acquireSqliteLock } from "../../adapters/store-sqlite/index.ts";
import type { SqlDatabase } from "../../ports/store.ts";
import { fail } from "../../serve/errors.ts";
import { isServeProjectName } from "../../serve/project-name.ts";
import { Registry } from "../../serve/registry.ts";

export type OpenServeDatabase = (
  path: string,
) => Promise<SqlDatabase & { close(): void }>;

export interface ServeBackupResult {
  readonly outDir: string;
  readonly files: readonly string[];
  readonly projects: readonly string[];
}

export interface ServeRestoreResult {
  readonly backupTime: string;
  readonly dataDir: string;
  readonly files: readonly string[];
  readonly projects: readonly string[];
}

interface ManifestEntry {
  readonly name: string;
  readonly sha256: string;
  readonly bytes: number;
}

const REGISTRY_FILE = "serve-meta.sqlite";
const RESTORE_PREFIX = ".serve-restore-";
const MANIFEST_MAX_BYTES = 1024 * 1024;
const MANIFEST_ERRORS = {
  oversize: "Backup manifest exceeds 1 MiB",
  hostile: "Backup manifest is not a regular file",
  missing: "Backup manifest is invalid",
} as const;
const COPY_ERRORS = {
  missing: "Backup file is missing",
  hostile: "Backup file is not a regular file",
  size: "Backup file size does not match manifest",
} as const;

export function requireCompleteRestore(entries: readonly string[]): void {
  if (entries.some((name) => name.startsWith(RESTORE_PREFIX)))
    throw fail(
      "INPUT_CONFLICT",
      "Restore is incomplete. Restore again into a clean, empty directory.",
    );
}

const LOCK_FILE = "serve.lock.sqlite";
const PROJECT_FILE = /^([a-z0-9][a-z0-9._-]{0,63})\.sqlite$/;

const sha256Of = (bytes: Buffer): string =>
  createHash("sha256").update(bytes).digest("hex");

const insidePath = (parent: string, child: string): boolean => {
  const offset = relative(parent, child);
  return (
    offset === "" ||
    (!offset.startsWith(".." + sep) && offset !== ".." && !isAbsolute(offset))
  );
};

function resolvedDestination(path: string): string {
  let ancestor = path;
  while (!pathExists(ancestor) && dirname(ancestor) !== ancestor)
    ancestor = dirname(ancestor);
  return resolve(canonicalPath(ancestor), relative(ancestor, path));
}

export interface ServeLockHandle {
  release(): void;
}

function isLockBusy(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as {
    code?: unknown;
    errcode?: unknown;
    errno?: unknown;
    message?: unknown;
  };
  return (
    candidate.code === "SQLITE_BUSY" ||
    candidate.errcode === 5 ||
    candidate.errno === 5 ||
    (typeof candidate.message === "string" &&
      /database is locked|database table is locked|SQLITE_BUSY/i.test(
        candidate.message,
      ))
  );
}

async function acquireServeLock(
  dataDir: string,
  mode: "shared" | "exclusive" | "reserved",
): Promise<ServeLockHandle> {
  ensurePrivateDirectory(dataDir);
  try {
    const lock = await acquireSqliteLock(join(dataDir, LOCK_FILE), mode);
    try {
      requireCompleteRestore(directoryEntries(dataDir));
      return lock;
    } catch (error) {
      lock.release();
      throw error;
    }
  } catch (error) {
    if (!isLockBusy(error)) throw error;
    if (mode === "reserved") {
      (await acquireServeSharedLock(dataDir)).release();
      throw fail(
        "INPUT_CONFLICT",
        "This home is already starting or running in another process. Stop that process before starting this home again.",
      );
    }
    throw fail(
      "INPUT_CONFLICT",
      mode === "exclusive"
        ? "Serve data directory is in use by a running server or another Serve command; stop it before backup or restore"
        : "Serve data directory is in use by a backup or restore; try again after it finishes",
    );
  }
}

export function acquireServeUpLock(dataDir: string): Promise<ServeLockHandle> {
  return acquireServeLock(dataDir, "reserved");
}

export function acquireServeSharedLock(
  dataDir: string,
): Promise<ServeLockHandle> {
  return acquireServeLock(dataDir, "shared");
}

export function acquireServeExclusiveLock(
  dataDir: string,
): Promise<ServeLockHandle> {
  return acquireServeLock(dataDir, "exclusive");
}

const onlyLockEntries = (entries: readonly string[]): boolean =>
  entries.every(
    (name) => name === LOCK_FILE || name === `${LOCK_FILE}-journal`,
  );

const closeHandles = (handles: readonly { close(): void }[]): void => {
  for (const handle of [...handles].reverse()) {
    try {
      handle.close();
    } catch {
      continue;
    }
  }
};

const discardStaging = (staging: string | undefined): void => {
  if (staging === undefined) return;
  try {
    removeDurable(staging, { recursive: true, force: true });
  } catch {
    return;
  }
};

const snapshot = (db: SqlDatabase, staging: string, name: string): void => {
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const target = join(staging, name);
  db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
  adoptPrivateFile(target);
};

function manifestFileProject(name: string): string | undefined {
  if (name === REGISTRY_FILE) return undefined;
  const match = PROJECT_FILE.exec(name)?.[1];
  return match !== undefined && isServeProjectName(match) ? match : undefined;
}

function parseManifest(raw: unknown): {
  files: readonly ManifestEntry[];
  backupTime: string;
} {
  function invalid(): never {
    throw fail("INPUT_INVALID", "Backup manifest is invalid");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) invalid();
  const record = raw as Record<string, unknown>;
  if (record.version !== 1 || !Array.isArray(record.files)) invalid();
  const time = record.createdAt;
  if (
    typeof time !== "number" ||
    !Number.isSafeInteger(time) ||
    !Number.isFinite(new Date(time).getTime())
  )
    invalid();
  const files: ManifestEntry[] = [];
  const names = new Set<string>();
  for (const entry of record.files as unknown[]) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry))
      invalid();
    const { name, sha256, bytes } = entry as Record<string, unknown>;
    if (typeof name !== "string") invalid();
    if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) invalid();
    if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0)
      invalid();
    if (
      basename(name) !== name ||
      name.includes("/") ||
      name.includes("\\") ||
      name.includes("..") ||
      names.has(name) ||
      (name !== REGISTRY_FILE && manifestFileProject(name) === undefined)
    )
      invalid();
    names.add(name);
    files.push({ name, sha256, bytes });
  }
  if (files.length === 0 || !names.has(REGISTRY_FILE)) invalid();
  return { files, backupTime: new Date(time).toISOString() };
}

export async function backupServeData(input: {
  readonly dataDir: string;
  readonly outDir: string;
  readonly now?: number;
  readonly openDatabase: OpenServeDatabase;
}): Promise<ServeBackupResult> {
  const dataDir = resolve(input.dataDir);
  const outDir = resolve(input.outDir);
  if (insidePath(dataDir, outDir) || insidePath(outDir, dataDir))
    throw fail(
      "INPUT_INVALID",
      "Backup output must be outside the data directory",
    );
  if (!pathIsDirectory(dataDir))
    throw fail("INPUT_INVALID", "Serve data directory does not exist");
  requireCompleteRestore(directoryEntries(dataDir));
  const registryPath = join(dataDir, REGISTRY_FILE);
  if (!pathExists(registryPath))
    throw fail("INPUT_INVALID", "Serve data directory is not initialized");
  const lock = await acquireServeExclusiveLock(dataDir);
  let staging: string | undefined;
  const handles: { close(): void }[] = [];
  try {
    const parent = dirname(outDir);
    ensurePrivateDirectory(parent);
    if (pathExists(outDir)) {
      if (!pathIsDirectory(outDir) || directoryEntries(outDir).length > 0)
        throw fail(
          "INPUT_CONFLICT",
          "Backup output already exists and is not empty",
        );
    }
    staging = makePrivateTempDirectory(join(parent, ".serve-backup-"));
    const registryHandle = await input.openDatabase(registryPath);
    handles.push(registryHandle);
    const registry = new Registry(registryHandle);
    if (!registry.initialized)
      throw fail("INPUT_INVALID", "Serve data directory is not initialized");
    const projects = registry.projects();
    const projectIds: string[] = [];
    const projectFiles: string[] = [];
    for (const project of projects) {
      if (!isServeProjectName(project.projectId))
        throw fail("INPUT_INVALID", "Registered project id is invalid");
      projectIds.push(project.projectId);
      const name = `${project.projectId}.sqlite`;
      const source = join(dataDir, name);
      if (!pathExists(source)) continue;
      const handle = await input.openDatabase(source);
      handles.push(handle);
      snapshot(handle, staging, name);
      projectFiles.push(name);
    }
    snapshot(registryHandle, staging, REGISTRY_FILE);
    const names = [REGISTRY_FILE, ...projectFiles];
    const files = names.map((name): ManifestEntry => {
      const bytes = readFileBytes(join(staging!, name));
      return { name, sha256: sha256Of(bytes), bytes: bytes.length };
    });
    const manifest = {
      version: 1,
      createdAt: input.now ?? Date.now(),
      files,
    };
    writePrivateFolder(staging, {
      "manifest.json": Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`),
    });
    if (pathExists(outDir)) removeEmptyDirectory(outDir);
    renameDurable(staging, outDir);
    staging = undefined;
    return { outDir, files: names, projects: projectIds };
  } finally {
    closeHandles(handles);
    discardStaging(staging);
    lock.release();
  }
}

export async function restoreServeData(input: {
  readonly fromDir: string;
  readonly dataDir: string;
  readonly openDatabase: OpenServeDatabase;
  readonly rotateRestoreEpoch?: (db: SqlDatabase) => void | Promise<void>;
}): Promise<ServeRestoreResult> {
  const fromDir = resolve(input.fromDir);
  const dataDir = resolve(input.dataDir);
  if (!pathIsDirectory(fromDir))
    throw fail("INPUT_INVALID", "Backup directory does not exist");
  const source = canonicalPath(fromDir);
  const destination = resolvedDestination(dataDir);
  if (
    insidePath(fromDir, dataDir) ||
    insidePath(dataDir, fromDir) ||
    insidePath(source, destination) ||
    insidePath(destination, source)
  )
    throw fail(
      "INPUT_INVALID",
      "Restore destination must be outside the backup directory",
    );
  const manifestRead = nodeFallbackFiles.read(
    join(fromDir, "manifest.json"),
    MANIFEST_MAX_BYTES,
  );
  if (manifestRead.kind !== "ok")
    throw fail("INPUT_INVALID", MANIFEST_ERRORS[manifestRead.kind]);
  let manifest: ReturnType<typeof parseManifest>;
  try {
    manifest = parseManifest(JSON.parse(manifestRead.text) as unknown);
  } catch (error) {
    if ((error as { code?: unknown }).code === "INPUT_INVALID") throw error;
    throw fail("INPUT_INVALID", "Backup manifest is invalid");
  }
  const { files, backupTime } = manifest;
  if (pathExists(dataDir)) {
    if (!pathIsDirectory(dataDir))
      throw fail("INPUT_CONFLICT", "Restore data directory must be empty");
    const entries = directoryEntries(dataDir);
    requireCompleteRestore(entries);
    if (!onlyLockEntries(entries))
      throw fail("INPUT_CONFLICT", "Restore data directory must be empty");
  }
  ensurePrivateDirectory(dataDir);
  const lock = await acquireServeExclusiveLock(dataDir);
  let staging: string | undefined;
  let publishing = false;
  const handles: { close(): void }[] = [];
  try {
    if (!onlyLockEntries(directoryEntries(dataDir)))
      throw fail("INPUT_CONFLICT", "Restore data directory must be empty");
    staging = makePrivateTempDirectory(join(dataDir, RESTORE_PREFIX));
    for (const entry of files) {
      const copied = copyRegularFileExact(
        join(fromDir, entry.name),
        join(staging, entry.name),
        entry.bytes,
      );
      if (copied !== "ok")
        throw fail("INPUT_INVALID", `${COPY_ERRORS[copied]}: ${entry.name}`);
      const bytes = readFileBytes(join(staging, entry.name));
      if (bytes.length !== entry.bytes || sha256Of(bytes) !== entry.sha256)
        throw fail(
          "INPUT_INVALID",
          `Backup file failed verification: ${entry.name}`,
        );
    }
    for (const entry of files) {
      const handle = await input.openDatabase(join(staging, entry.name));
      handles.push(handle);
      const rows = handle.all("PRAGMA integrity_check");
      if (rows.length !== 1 || String(rows[0]?.integrity_check) !== "ok")
        throw fail(
          "INPUT_INVALID",
          `Backup database is corrupt: ${entry.name}`,
        );
      handle.close();
      handles.pop();
    }
    const registryHandle = await input.openDatabase(
      join(staging, REGISTRY_FILE),
    );
    handles.push(registryHandle);
    const registry = new Registry(registryHandle);
    if (!registry.initialized)
      throw fail("INPUT_INVALID", "Backup registry is not initialized");
    const projects = registry.projects();
    const projectIds: string[] = [];
    for (const project of projects) {
      if (!isServeProjectName(project.projectId))
        throw fail("INPUT_INVALID", "Registered project id is invalid");
      projectIds.push(project.projectId);
    }
    for (const entry of files) {
      const project = manifestFileProject(entry.name);
      if (project !== undefined && !projectIds.includes(project))
        throw fail(
          "INPUT_INVALID",
          "Backup contains an unregistered project database",
        );
    }
    for (const project of projects) {
      registryHandle.run(
        "UPDATE serve_projects SET path=? WHERE project_id=?",
        [join(dataDir, `${project.projectId}.sqlite`), project.projectId],
      );
    }
    if (input.rotateRestoreEpoch !== undefined) {
      for (const entry of files) {
        if (manifestFileProject(entry.name) === undefined) continue;
        const handle = await input.openDatabase(join(staging, entry.name));
        handles.push(handle);
        await input.rotateRestoreEpoch(handle);
        handle.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        handle.close();
        handles.pop();
      }
    }
    registryHandle.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    registryHandle.close();
    handles.pop();
    publishing = true;
    for (const { name } of files) {
      if (name !== REGISTRY_FILE)
        renameDurable(join(staging, name), join(dataDir, name));
    }
    renameDurable(join(staging, REGISTRY_FILE), join(dataDir, REGISTRY_FILE));
    removeDurable(staging, { recursive: true, force: true });
    return {
      dataDir,
      backupTime,
      files: files.map((entry) => entry.name),
      projects: projectIds,
    };
  } finally {
    closeHandles(handles);
    if (!publishing) discardStaging(staging);
    lock.release();
  }
}
