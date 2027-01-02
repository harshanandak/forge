import { Database } from "bun:sqlite";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  prefixFor,
  savepointTransactions,
  sealFor,
  serveKvSchema,
} from "../cloud/src/serve-bridge.ts";
import {
  PROMOTE_OPERATION,
  RESUME_OPERATION,
} from "../cloud/src/v3-authority.ts";
import { archivedCheck } from "../cloud/src/v3-checkpoint.ts";
import { importV3, refuseAdmit } from "../cloud/src/v3-import.ts";
import {
  promoteV3,
  resumeV3,
  serveAdminAuthority,
} from "../cloud/src/v3-promote.ts";
import {
  readPortableObject,
  restoreV3Object,
} from "../cloud/src/v3-restore.ts";
import type { Seal } from "../cloud/src/v3-seal.ts";
import {
  readV3GlobalControl,
  readV3Root,
  recoverV3,
  unavailable,
} from "../cloud/src/v3-store.ts";
import { loadBinding } from "../src/adapters/store-sqlite/index.ts";
import { reservePrivateFile } from "../src/adapters/store-sqlite/file-ops.ts";
import {
  acquireServeExclusiveLock,
  requireCompleteRestore,
} from "../src/assembly/serve/backup.ts";
import { wrapBinding } from "../src/assembly/serve/commands.ts";
import { digestValue } from "../src/core/config/pointer.ts";
import type { SqlDatabase } from "../src/ports/store.ts";
import { isServeProjectName } from "../src/serve/project-name.ts";
import { ForgeFailure } from "../src/contract/failure.ts";
import { Registry } from "../src/serve/registry.ts";
import { bundleFor, loadProjection } from "./import-v3.ts";
import { parityReport, parityTarget } from "./import-v3-compare.ts";

class Refusal extends Error {}

export function openPinned<T extends { close(): void }>(
  file: string,
  openFile: (file: string) => T,
) {
  const identity = () => {
    const stat = lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n)
      throw new Refusal("Expected a regular Home file with a single link");
    return [stat.dev, stat.ino].join(":");
  };
  const expected = identity();
  const opened = openFile(file);
  try {
    if (identity() !== expected)
      throw new Refusal("A Home file was replaced while it was opened");
    return opened;
  } catch (error) {
    opened.close();
    throw error;
  }
}

function sameProject(registered: string, path: string) {
  if (registered === path) return true;
  if (basename(registered) !== basename(path)) return false;
  try {
    const a = lstatSync(dirname(registered), { bigint: true });
    const b = lstatSync(dirname(path), { bigint: true });
    return (
      a.isDirectory() &&
      b.isDirectory() &&
      a.dev !== 0n &&
      a.ino !== 0n &&
      a.dev === b.dev &&
      a.ino === b.ino
    );
  } catch {
    return false;
  }
}

function checkStopped(file: string) {
  for (const suffix of ["-wal", "-journal"])
    if (lstatSync(file + suffix, { throwIfNoEntry: false })?.size)
      throw new Refusal("The Home is running or was not stopped cleanly");
}

function openCopy(file: string) {
  const bytes = readFileSync(file);
  if (!bytes.length) return new Database(":memory:", { safeIntegers: true });
  bytes.fill(1, 18, 20);
  return Database.deserialize(bytes, { safeIntegers: true });
}

function openForWork(db: SqlDatabase, seal: Seal, project: string) {
  const { activationDigest } = readV3Root(db, seal);
  if (activationDigest === undefined) throw unavailable();
  const now = Date.now();
  const call = () => ({
    db,
    seal,
    project,
    admit: refuseAdmit,
    now,
    image: recoverV3(
      db,
      seal,
      archivedCheck(db, { admit: refuseAdmit, failure: unavailable }),
    ),
  });
  promoteV3({
    ...call(),
    authority: serveAdminAuthority(
      PROMOTE_OPERATION,
      activationDigest,
      activationDigest,
      now,
    ),
  });
  const resume = call();
  const control = digestValue(readV3GlobalControl(db, resume.image));
  resumeV3({
    ...resume,
    authority: serveAdminAuthority(
      RESUME_OPERATION,
      activationDigest,
      control,
      now,
    ),
  });
}

function options(args: string[]) {
  try {
    return parseArgs({
      args,
      options: {
        from: { type: "string" },
        project: { type: "string" },
        "data-dir": { type: "string" },
        apply: { type: "boolean" },
        "accept-left-behind": { type: "string" },
      },
    });
  } catch {
    throw new Refusal("Invalid options");
  }
}

export async function importHome(args: string[]) {
  const { values } = options(args);
  const { from, project, apply } = values;
  const dir = values["data-dir"],
    ack = values["accept-left-behind"];
  if (!from || !project || !dir || !isServeProjectName(project))
    throw new Refusal("Expected --from, --data-dir and --project");
  const source = await loadProjection({
    backup: join(from, "backup.sqlite"),
    manifest: join(from, "source.json"),
    measureOnly: true,
  });
  const { report, sha256 } = source.leftBehind;
  const summary = {
    counts: {
      issues: source.issues.length,
      comments: source.comments.length,
      links: source.links.length,
    },
    repaired: source.repaired,
    leftBehind: report,
    leftBehindSha256: sha256,
  };
  const refuse = (reason: string) => ({ ...summary, ok: false, reason });
  if (report.liveLeases) return refuse("Live claims cannot be imported");
  if (prefixFor({}, project) !== source.prefix)
    return refuse("Project prefix differs from export");
  const bundle = bundleFor(source);
  const home = resolve(dir);
  const metaPath = join(home, "serve-meta.sqlite");
  if (!existsSync(metaPath)) return refuse("Missing Home");
  const connect = await loadBinding();
  let committed = false;
  let warning = false;
  function cleanup(close: () => void) {
    try {
      close();
    } catch (error) {
      if (!committed) throw error;
      warning = true;
    }
  }
  const run = (write: boolean) => {
    const open = (file: string) =>
      wrapBinding(
        openPinned(file, (path) =>
          write ? connect(path, false) : openCopy(path),
        ),
      );
    checkStopped(metaPath);
    const meta = open(metaPath);
    try {
      const registry = new Registry(meta);
      const path = join(home, project + ".sqlite");
      const registered = registry.project(project)?.path;
      if (
        !registry.initialized ||
        !registered ||
        !sameProject(registered, path)
      )
        return refuse("Project not registered");
      if (
        apply &&
        (report.records.length || ack !== undefined) &&
        ack !== sha256
      )
        return refuse("Expected --accept-left-behind with preview hash");
      checkStopped(path);
      const missing = !existsSync(path);
      if (missing && write) reservePrivateFile(path);
      const raw =
        missing && !write
          ? wrapBinding(new Database(":memory:", { safeIntegers: true }))
          : open(path);
      try {
        const db = savepointTransactions(raw);
        const empty = () =>
          db
            .all(
              "SELECT type, name, sql FROM sqlite_schema WHERE NOT (type='index' AND tbl_name='forge_serve_kv' AND name='sqlite_autoindex_forge_serve_kv_1' AND sql IS NULL)",
            )
            .every(
              (row) =>
                row.type === "table" &&
                row.name === "forge_serve_kv" &&
                row.sql === `CREATE TABLE ${serveKvSchema}` &&
                !db.get("SELECT 1 FROM forge_serve_kv LIMIT 1"),
            );
        if (!empty()) return refuse("Project is not empty");

        const seal = sealFor(registry.sealFor(project));
        const result = db.transaction(() => {
          if (!empty()) return refuse("Project is not empty");
          const { r2Key, portable: bytes } = importV3(
            db,
            seal,
            bundle,
            write ? ack : sha256,
          );
          const portable = readPortableObject(seal, r2Key, bytes);
          restoreV3Object(
            db,
            seal,
            portable,
            refuseAdmit,
            undefined,
            undefined,
            project,
            "local",
          );
          const parity = parityReport(source, parityTarget(db, seal));
          if (!parity.ok) {
            const ids = parity.diffs.slice(0, 10).map((d) => d.key);
            throw new Refusal("Differences: " + ids.join(", "));
          }
          openForWork(db, seal, project);
          return { ...summary, ok: true, parity };
        });
        committed = write && result.ok;
        return result;
      } finally {
        cleanup(() => raw.close());
      }
    } finally {
      cleanup(() => meta.close());
    }
  };
  if (!apply) requireCompleteRestore(readdirSync(home));
  const lock = apply ? await acquireServeExclusiveLock(home) : undefined;
  let result;
  try {
    const preview = run(false);
    if (!apply || !preview.ok) return preview;
    result = run(true);
  } finally {
    if (lock) cleanup(() => lock.release());
  }
  return warning
    ? { ...result, warning: "Import committed but cleanup failed" }
    : result;
}

export function importFailure(error: unknown) {
  const code: unknown =
    error instanceof ForgeFailure
      ? error.error.code
      : (Object(error) as { code?: unknown }).code;
  const messages = new Map([
    ["INPUT_INVALID", "Invalid import input"],
    ["INPUT_CONFLICT", "Home is in use or conflicts with this import"],
    ["STORAGE_LIMIT_EXCEEDED", "Import exceeds Home capacity"],
    ["UNAVAILABLE", "Import unavailable"],
    ["ENOENT", "Required file is missing"],
    ["EACCES", "Access denied"],
    ["EPERM", "Operation denied"],
    ["SQLITE_BUSY", "Database is busy"],
  ]);
  const known = typeof code === "string" && messages.has(code);
  const reason =
    error instanceof Refusal
      ? error.message
      : known
        ? code + ": " + messages.get(code)!
        : "Import failed";
  return { ok: false, reason };
}

if (import.meta.main) {
  const result = await importHome(process.argv.slice(2)).catch(importFailure);
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}
