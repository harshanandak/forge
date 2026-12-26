import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  checkStoredFormat,
  MIN_READER_RECORD,
  STORAGE_READER_VERSION,
} from "../../../cloud/src/format-guard.ts";
import { PRAGMA_TABLE, type DurableStorage } from "../../../cloud/src/store.ts";
import {
  assertSafeDeviceEnv,
  assertStoreFileExists,
  buildIsolatedEnv,
} from "./env-guard.ts";

interface LocalResult {
  readonly caseId: string;
  readonly pass: boolean;
  readonly details: Record<string, unknown>;
  readonly failures: readonly string[];
}

function initThrowawayProject(dir: string, projectId: string): string {
  mkdirSync(join(dir, ".forge"), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, ".forge", "config.yaml"),
    "schemaVersion: forge.config/1\nblocks:\n  memory: {}\n  work: {}\n",
  );
  writeFileSync(
    join(dir, ".forge", "project.json"),
    JSON.stringify({ schema: 1, id: projectId }),
  );
  return dir;
}

function runForge(
  binPath: string,
  cwd: string,
  env: Record<string, string>,
  args: readonly string[],
) {
  assertSafeDeviceEnv(env);
  const res = spawnSync("node", [binPath, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  });
  let json: Record<string, unknown> | undefined;
  try {
    json = JSON.parse(res.stdout) as Record<string, unknown>;
  } catch {
    json = undefined;
  }
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    json,
  };
}

function realStoreMtime(): number | undefined {
  const realPath = join(homedir(), ".forge", "records.sqlite");
  try {
    return statSync(realPath).mtimeMs;
  } catch {
    return undefined;
  }
}

export function runIsolationProof(
  soakBase: string,
  mainBin: string,
): LocalResult {
  const failures: string[] = [];
  const dir = join(soakBase, `proof-${randomUUID().slice(0, 8)}`);
  const proj = initThrowawayProject(join(dir, "repo"), randomUUID());
  const env = buildIsolatedEnv({
    baseDir: dir,
    deviceId: "soak-proof",
    sessionId: "soak-proof-sess",
  });
  const beforeRealMtime = realStoreMtime();
  const res = runForge(mainBin, proj, env, [
    "memory",
    "add",
    "--input",
    JSON.stringify({ level: "device", text: "isolation proof note" }),
  ]);
  const afterRealMtime = realStoreMtime();
  let isolatedRecords = "";
  try {
    isolatedRecords = assertStoreFileExists(env.FORGE_DEVICE_ROOT!);
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
  }
  if (res.status !== 0) {
    failures.push(`memory add failed with exit ${res.status}: ${res.stderr.slice(0, 300)}`);
  }
  if (beforeRealMtime !== afterRealMtime) {
    failures.push(
      `real store mtime changed during isolated command: ${beforeRealMtime} -> ${afterRealMtime}`,
    );
  }
  return {
    caseId: "isolation-proof",
    pass: failures.length === 0,
    details: {
      isolatedRecordsExists: existsSync(isolatedRecords),
      realStoreMtimeBefore: beforeRealMtime ?? null,
      realStoreMtimeAfter: afterRealMtime ?? null,
      exitCode: res.status,
    },
    failures,
  };
}

export function runOfflineDivergenceCase(
  soakBase: string,
  mainBin: string,
): LocalResult {
  const failures: string[] = [];
  const projectId = randomUUID();
  const baseA = join(soakBase, `offline-a-${randomUUID().slice(0, 8)}`);
  const baseB = join(soakBase, `offline-b-${randomUUID().slice(0, 8)}`);
  const repoA = initThrowawayProject(join(baseA, "repo"), projectId);
  const repoB = initThrowawayProject(join(baseB, "repo"), projectId);
  const envA = buildIsolatedEnv({
    baseDir: baseA,
    deviceId: "offline-dev-a",
    sessionId: "offline-sess-a",
  });
  const envB = buildIsolatedEnv({
    baseDir: baseB,
    deviceId: "offline-dev-b",
    sessionId: "offline-sess-b",
  });

  const cA = runForge(mainBin, repoA, envA, [
    "issue",
    "create",
    "--input",
    JSON.stringify({ title: "Offline edit A" }),
  ]);
  const cB = runForge(mainBin, repoB, envB, [
    "issue",
    "create",
    "--input",
    JSON.stringify({ title: "Offline edit B" }),
  ]);
  if (cA.status !== 0 || cB.status !== 0) {
    failures.push(`offline creates failed: A=${cA.status} B=${cB.status}`);
  }
  const idA = (cA.json?.result as { id?: string } | undefined)?.id;
  const idB = (cB.json?.result as { id?: string } | undefined)?.id;
  const showA = runForge(mainBin, repoA, envA, [
    "issue",
    "show",
    "--input",
    JSON.stringify({ id: idA }),
  ]);
  const showB = runForge(mainBin, repoB, envB, [
    "issue",
    "show",
    "--input",
    JSON.stringify({ id: idB }),
  ]);
  const titleA = (showA.json?.result as { title?: string } | undefined)?.title;
  const titleB = (showB.json?.result as { title?: string } | undefined)?.title;
  if (titleA !== "Offline edit A" || titleB !== "Offline edit B") {
    failures.push(`unexpected offline titles: ${titleA} / ${titleB}`);
  }
  return {
    caseId: "C-local-offline-divergence",
    pass: failures.length === 0,
    details: {
      idA,
      idB,
      sameIdCollisionAcrossOfflineStores: idA === idB,
      titleA,
      titleB,
    },
    failures,
  };
}

export function runVersionMismatchCase(
  soakBase: string,
  mainBin: string,
  oldBin: string,
): LocalResult {
  const failures: string[] = [];
  if (!existsSync(oldBin)) {
    return {
      caseId: "G-version-mismatch",
      pass: false,
      details: { oldBinPresent: false },
      failures: [`Old build binary missing at ${oldBin}`],
    };
  }
  const dir = join(soakBase, `version-mismatch-${randomUUID().slice(0, 8)}`);
  const repo = initThrowawayProject(join(dir, "repo"), randomUUID());
  const env = buildIsolatedEnv({
    baseDir: dir,
    deviceId: "soak-version",
    sessionId: "soak-version-sess",
  });
  const oldWrite = runForge(oldBin, repo, env, [
    "memory",
    "add",
    "--input",
    JSON.stringify({ level: "device", text: "created by 4c06701c4" }),
  ]);
  if (oldWrite.status !== 0) {
    failures.push(`old build initial write failed (${oldWrite.status}): ${oldWrite.stderr.slice(0, 300)}`);
  }

  const deviceRoot = env.FORGE_DEVICE_ROOT!;
  const recordsPath = join(deviceRoot, "records.sqlite");
  const migrationsBefore = readMigrations(recordsPath);

  const mainFail = runForge(mainBin, repo, env, ["issue", "NO_SUCH_VERB"]);
  const migrationsAfterFail = readMigrations(recordsPath);
  if (JSON.stringify(migrationsBefore) !== JSON.stringify(migrationsAfterFail)) {
    failures.push(
      `failed command migrated old store: ${migrationsBefore.at(-1)} -> ${migrationsAfterFail.at(-1)}`,
    );
  }

  const mainUpgrade = runForge(mainBin, repo, env, [
    "memory",
    "add",
    "--input",
    JSON.stringify({ level: "device", text: "upgraded by main" }),
  ]);
  if (mainUpgrade.status !== 0) {
    failures.push(`main upgrade write failed (${mainUpgrade.status}): ${mainUpgrade.stderr.slice(0, 300)}`);
  }
  const migrationsAfterUpgrade = readMigrations(recordsPath);
  const backups = readdirSync(deviceRoot).filter((name) =>
    name.includes(".before-"),
  );
  const warnings = (mainUpgrade.json?.warnings as Array<{ code?: string }> | undefined) ?? [];
  const sawUpgradeWarning = warnings.some((w) => w.code === "STORE_UPGRADED");
  if (migrationsAfterUpgrade.length > migrationsBefore.length) {
    if (backups.length === 0) failures.push("store upgraded without backup file");
    if (!sawUpgradeWarning) failures.push("store upgraded without STORE_UPGRADED warning");
  }

  const oldRead = runForge(oldBin, repo, env, [
    "memory",
    "search",
    "--input",
    JSON.stringify({ level: "device", query: "upgraded" }),
  ]);
  const oldWriteAfter = runForge(oldBin, repo, env, [
    "memory",
    "add",
    "--input",
    JSON.stringify({ level: "device", text: "old write after upgrade" }),
  ]);
  if (oldWriteAfter.status === 0) {
    failures.push("old build 4c06701c4 was ALLOWED to write to upgraded main store");
  }
  const futureDb = new Database(recordsPath);
  try {
    futureDb.run("INSERT INTO state_migrations (id) VALUES ('999_soak_future_test')");
  } finally {
    futureDb.close();
  }
  const mainAgainstFuture = runForge(mainBin, repo, env, [
    "memory",
    "add",
    "--input",
    JSON.stringify({ level: "device", text: "main write against future store" }),
  ]);
  if (mainAgainstFuture.status === 0) {
    failures.push("main build was ALLOWED to write to store with future migration 999_soak_future_test");
  }
  const mainFutureDb = new Database(recordsPath);
  try {
    mainFutureDb.run("DELETE FROM state_migrations WHERE id='999_soak_future_test'");
  } finally {
    mainFutureDb.close();
  }
  const integrity = integrityCheck(recordsPath);
  if (integrity !== "ok") {
    failures.push(`PRAGMA integrity_check failed after downgrade attempts: ${integrity}`);
  }

  const cloudDb = new Database(":memory:");
  try {
    cloudDb.exec(`CREATE TABLE ${PRAGMA_TABLE} (name TEXT PRIMARY KEY, value INTEGER NOT NULL)`);
    cloudDb.run(`INSERT INTO ${PRAGMA_TABLE} (name, value) VALUES (?, ?)`, [
      MIN_READER_RECORD,
      STORAGE_READER_VERSION + 5,
    ]);
    const fakeStorage = {
      sql: {
        exec(sql: string, ...bindings: unknown[]) {
          const rows = cloudDb.query(sql).all(...(bindings as never[]));
          return { toArray: () => rows };
        },
      },
    } as unknown as DurableStorage;
    const checked = checkStoredFormat(fakeStorage);
    if (checked.ok || checked.reason !== "binary_too_old") {
      failures.push(`expected binary_too_old for future min_reader_version, got ${JSON.stringify(checked)}`);
    }
  } finally {
    cloudDb.close();
  }

  return {
    caseId: "G-version-mismatch",
    pass: failures.length === 0,
    details: {
      oldWriteExit: oldWrite.status,
      mainFailExit: mainFail.status,
      migrationsBeforeLast: migrationsBefore.at(-1) ?? null,
      migrationsAfterUpgradeLast: migrationsAfterUpgrade.at(-1) ?? null,
      backupCount: backups.length,
      sawUpgradeWarning,
      oldReadExit: oldRead.status,
      oldReadErrorCode: (oldRead.json?.error as { code?: string } | undefined)?.code ?? null,
      oldWriteAfterExit: oldWriteAfter.status,
      oldWriteAfterErrorCode:
        (oldWriteAfter.json?.error as { code?: string } | undefined)?.code ?? null,
      oldWriteAfterErrorMessage:
        (oldWriteAfter.json?.error as { message?: string } | undefined)?.message ?? null,
      mainAgainstFutureExit: mainAgainstFuture.status,
      mainAgainstFutureCode:
        (mainAgainstFuture.json?.error as { code?: string } | undefined)?.code ?? null,
      mainAgainstFutureMessage:
        (mainAgainstFuture.json?.error as { message?: string } | undefined)?.message ?? null,
      oldWriteAfterStderr: oldWriteAfter.stderr.slice(0, 200),
      integrity,
    },
    failures,
  };
}

function readMigrations(dbPath: string): string[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db
      .query<{ id: string }, []>("SELECT id FROM state_migrations ORDER BY id")
      .all()
      .map((row) => row.id);
  } catch {
    return [];
  } finally {
    db.close();
  }
}

function integrityCheck(dbPath: string): string {
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get();
    return row?.integrity_check ?? "missing";
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const soakBase = process.argv[2];
  const mainBin = resolve(process.argv[3] ?? "dist/bin/forge.js");
  const oldBin = resolve(
    process.argv[4] ?? ".worktrees/soak-base-4c06701c4/dist/bin/forge.js",
  );
  if (!soakBase) {
    process.stderr.write("Usage: cases-local.ts <soakBase> [mainBin] [oldBin]\n");
    process.exit(2);
  }
  const proof = runIsolationProof(soakBase, mainBin);
  const offline = proof.pass
    ? runOfflineDivergenceCase(soakBase, mainBin)
    : { caseId: "C-local-offline-divergence", pass: false, details: {}, failures: ["skipped: proof failed"] };
  const version = proof.pass
    ? runVersionMismatchCase(soakBase, mainBin, oldBin)
    : { caseId: "G-version-mismatch", pass: false, details: {}, failures: ["skipped: proof failed"] };
  process.stdout.write(`${JSON.stringify({ proof, offline, version }, null, 2)}\n`);
  if (!proof.pass || !offline.pass || !version.pass) process.exit(1);
}
