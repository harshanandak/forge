import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  ensurePrivateDirectory,
  reservePrivateFile,
} from "../../adapters/store-sqlite/file-ops.ts";
import {
  loadBinding,
  statementColumnCount,
} from "../../adapters/store-sqlite/index.ts";
import { ForgeFailure } from "../../contract/failure.ts";
import { validateWithSchema } from "../../contract/schema.ts";
import { bindContext } from "../../contract/context.ts";
import { refuse } from "../../core/trust/index.ts";
import type { Warning } from "../../generated/types.ts";
import type { SqlDatabase, SqlRow, SqlValue } from "../../ports/store.ts";
import { ProjectStore } from "../../serve/project-store.ts";
import { Registry } from "../../serve/registry.ts";
import { isServeProjectName } from "../../serve/project-name.ts";
import { switchToWal } from "../../serve/wal.ts";
import type { V3Host } from "#serve-bridge";
import { createWsServerPort } from "../../adapters/ws-server/index.ts";
import { SYNC_WS_MAX_PAYLOAD } from "../../serve/sync.ts";
import { createServeServer } from "../../serve/server.ts";
import {
  acquireServeSharedLock,
  acquireServeExclusiveLock,
  acquireServeListingLock,
  backupServeData,
  restoreServeData,
  type OpenServeDatabase,
} from "./backup.ts";

export type { V3Call, V3Host, V3HostOptions } from "#serve-bridge";

let bridgePromise: Promise<typeof import("#serve-bridge")> | undefined;

export async function createServeV3Host(options?: {
  readonly prefix?: string;
  readonly env?: unknown;
}): Promise<V3Host> {
  bridgePromise ??= import("#serve-bridge");
  const bridge = await bridgePromise;
  return bridge.createV3Host(options ?? {});
}
import type { ForegroundHandler } from "../first-party.ts";

type Connect = Awaited<ReturnType<typeof loadBinding>>;
type Binding = ReturnType<Connect>;

function wrapBinding(binding: Binding): SqlDatabase & { close(): void } {
  let depth = 0;
  let counter = 0;
  const prepareStatement = (sql: string): ReturnType<Binding["prepare"]> => {
    const statement = binding.prepare(sql);
    statement.setReadBigInts?.(true);
    return statement;
  };
  return {
    exec(sql) {
      binding.exec(sql);
    },
    run(sql, params: readonly SqlValue[] = []) {
      const statement = prepareStatement(sql);
      try {
        const result = statement.run(...params);
        return {
          changes: Number(result.changes),
          lastInsertRowid: result.lastInsertRowid,
        };
      } finally {
        statement.finalize?.();
      }
    },
    get(sql, params: readonly SqlValue[] = []) {
      const statement = prepareStatement(sql);
      try {
        return (statement.get(...params) ?? undefined) as SqlRow | undefined;
      } finally {
        statement.finalize?.();
      }
    },
    all(sql, params: readonly SqlValue[] = []) {
      const statement = prepareStatement(sql);
      try {
        return statement.all(...params) as SqlRow[];
      } finally {
        statement.finalize?.();
      }
    },
    prepare(sql: string, params: readonly SqlValue[] = []) {
      const statement = prepareStatement(sql);
      const columnCount = statementColumnCount(statement);
      let finished = false;
      const finish = (): void => {
        if (finished) return;
        finished = true;
        statement.finalize?.();
      };
      return {
        columnCount,
        all: () => {
          try {
            return statement.all(...params) as SqlRow[];
          } finally {
            finish();
          }
        },
        run: () => {
          try {
            const result = statement.run(...params);
            return {
              changes: Number(result.changes),
              lastInsertRowid: result.lastInsertRowid,
            };
          } finally {
            finish();
          }
        },
      };
    },
    transaction<T>(body: () => T): T {
      if (depth > 0) {
        counter += 1;
        const name = `forge_serve_sp_${counter}`;
        binding.exec(`SAVEPOINT ${name}`);
        depth += 1;
        try {
          const result = body();
          binding.exec(`RELEASE ${name}`);
          return result;
        } catch (error) {
          try {
            binding.exec(`ROLLBACK TO ${name}`);
            binding.exec(`RELEASE ${name}`);
          } catch {
            throw error;
          }
          throw error;
        } finally {
          depth -= 1;
        }
      }
      binding.exec("BEGIN IMMEDIATE");
      depth = 1;
      try {
        const result = body();
        binding.exec("COMMIT");
        return result;
      } catch (error) {
        try {
          binding.exec("ROLLBACK");
        } catch {
          throw error;
        }
        throw error;
      } finally {
        depth = 0;
      }
    },
    close() {
      binding.close();
    },
  };
}

interface OpenMeta {
  readonly registry: Registry;
  readonly dataDir: string;
  close(): void;
}

function serveDataDir(args: Record<string, unknown>): string {
  const dataDir = args.dataDir;
  if (typeof dataDir !== "string" || dataDir === "")
    refuse("INPUT_INVALID", "dataDir must be a non-empty string");
  return resolve(dataDir);
}

async function openMeta(dataDir: string): Promise<OpenMeta> {
  ensurePrivateDirectory(dataDir);
  const metaPath = join(dataDir, "serve-meta.sqlite");
  try {
    reservePrivateFile(metaPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const connect = await loadBinding();
  const binding = connect(metaPath, false);
  binding.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
  const db = wrapBinding(binding);
  try {
    await switchToWal(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return { registry: new Registry(db), dataDir, close: () => db.close() };
}

function projectStores(meta: OpenMeta): Promise<ProjectStore> {
  return loadBinding().then((connect) => {
    const open = (path: string): Promise<SqlDatabase> => {
      ensurePrivateDirectory(dirname(path));
      try {
        reservePrivateFile(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const binding = connect(path, false);
      binding.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
      return Promise.resolve(wrapBinding(binding));
    };
    return new ProjectStore(meta.registry, meta.dataDir, open, (db) => {
      (db as unknown as { close(): void }).close();
    });
  });
}

function requireInitialized(meta: OpenMeta): void {
  if (!meta.registry.initialized)
    refuse("INPUT_INVALID", "Run forge serve init first");
}

function requireProjectName(project: string): string {
  if (!isServeProjectName(project))
    refuse("INPUT_INVALID", "project must be a valid project name");
  return project;
}

const openDatabaseAt: OpenServeDatabase = async (path) => {
  const connect = await loadBinding();
  const binding = connect(path, false);
  binding.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
  return wrapBinding(binding);
};

async function closeAsWarning(
  close: () => Promise<void> | void,
  warnings: Warning[],
  message: string,
): Promise<void> {
  try {
    await close();
  } catch {
    warnings.push({ code: "UNAVAILABLE", message });
  }
}

function stringArg(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value === "")
    refuse("INPUT_INVALID", `${key} must be a non-empty string`);
  return value;
}

type Execute = (
  meta: OpenMeta,
  args: Record<string, unknown>,
  signal: AbortSignal | undefined,
  warnings: Warning[],
) => Promise<object> | object;

export async function waitForServeStop(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  let stop: (() => void) | undefined;
  try {
    await new Promise<void>((resolveStop) => {
      stop = (): void => resolveStop();
      signal?.addEventListener("abort", stop, { once: true });
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
  } finally {
    if (stop !== undefined) {
      signal?.removeEventListener("abort", stop);
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  }
}

async function listingDatabase(path: string) {
  const live = existsSync(path + "-wal");
  if (live && !existsSync(path + "-shm"))
    refuse(
      "UNAVAILABLE",
      "Cannot list a WAL database without its shared memory file",
    );
  return wrapBinding((await loadBinding(!live))(path, true));
}

function bindingProjects(meta: OpenMeta) {
  const requested = new Set(
    (process.env.FORGE_BINDING_PROJECTS ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean),
  );
  for (const name of requested)
    if (!meta.registry.project(name))
      refuse(
        "INPUT_INVALID",
        "FORGE_BINDING_PROJECTS names an unregistered project: " + name,
      );

  for (const name of requested)
    if (meta.registry.binding(name) === false)
      refuse(
        "INPUT_INVALID",
        "FORGE_BINDING_PROJECTS names disabled project " +
          name +
          ". Run forge serve binding enable locally or remove it from the variable.",
      );
  return meta.registry
    .projects()
    .filter(
      ({ projectId }) =>
        meta.registry.binding(projectId) ?? requested.has(projectId),
    );
}
async function prepareApproval(
  stores: ProjectStore,
  selected: ReturnType<typeof bindingProjects>,
) {
  if (selected.length) {
    const bridge = await import("#serve-bridge");
    const connect = await loadBinding();
    for (const row of selected) {
      if (!existsSync(row.path)) continue;
      const db = wrapBinding(connect(row.path, true));
      try {
        bridge.serveTrackingReady(db);
      } finally {
        db.close();
      }
    }
    for (const row of selected) {
      const { db } = await stores.open(row.projectId);
      bridge.initializeServeDirectory(db, true);
    }
  }
}
async function enableApproval(
  meta: OpenMeta,
  selected: ReturnType<typeof bindingProjects>,
) {
  const stores = await projectStores(meta);
  try {
    await prepareApproval(stores, selected);
    for (const row of selected) meta.registry.setBinding(row.projectId, true);
  } finally {
    await stores.closeAll();
  }
}
async function startLock(dataDir: string) {
  const shared = await acquireServeSharedLock(dataDir);
  if (!process.env.FORGE_BINDING_PROJECTS) return shared;
  try {
    const meta = await openMeta(dataDir);
    try {
      requireInitialized(meta);
      if (
        bindingProjects(meta).every((row) =>
          meta.registry.binding(row.projectId),
        )
      )
        return shared;
    } finally {
      meta.close();
    }
  } catch (error) {
    shared.release();
    throw error;
  }
  shared.release();
  const exclusive = await acquireServeExclusiveLock(dataDir);
  try {
    const meta = await openMeta(dataDir);
    try {
      requireInitialized(meta);
      await enableApproval(meta, bindingProjects(meta));
    } finally {
      meta.close();
    }
  } finally {
    exclusive.release();
  }
  return acquireServeSharedLock(dataDir);
}

const handler =
  (execute: Execute): ForegroundHandler =>
  async ({ op, input, context, dryRun }, target, _paths, signal) => {
    const bound = bindContext(target.declaration, context);
    if (!bound.ok) throw new ForgeFailure(bound.error);
    if (bound.context.variant !== "stateless")
      refuse("INPUT_INVALID", "Serve commands are stateless.");
    if (dryRun && target.declaration.effects.length)
      refuse("UNAVAILABLE", "This operation has no dry-run contract");
    if (validateWithSchema(target.inputSchema, input, "redacted").length)
      refuse("INPUT_INVALID", "Invalid serve arguments.");
    const args = input as Record<string, unknown>;
    const dataDir = serveDataDir(args);
    const listing = op === "serve.device-list";
    if (
      (listing ||
        op === "serve.device-approve" ||
        op === "serve.device-deny" ||
        op === "serve.device-revoke") &&
      !existsSync(join(dataDir, "serve-meta.sqlite"))
    )
      refuse("INPUT_INVALID", "Run forge serve init first");
    const lock = await (
      listing
        ? acquireServeListingLock
        : op === "serve.start"
          ? startLock
          : op === "serve.binding-enable" || op === "serve.binding-disable"
            ? acquireServeExclusiveLock
            : acquireServeSharedLock
    )(dataDir);
    let meta: OpenMeta;
    try {
      if (listing) {
        const db = await listingDatabase(join(dataDir, "serve-meta.sqlite"));
        try {
          meta = {
            registry: new Registry(db, true),
            dataDir,
            close: () => db.close(),
          };
        } catch (error) {
          db.close();
          throw error;
        }
      } else meta = await openMeta(dataDir);
    } catch (error) {
      lock.release();
      throw error;
    }
    try {
      const warnings: Warning[] = [];
      let result: object | undefined;
      let failure: unknown;
      let failed = false;
      try {
        result = await execute(meta, args, signal, warnings);
      } catch (error) {
        failed = true;
        failure = error;
      }
      if (failed) {
        await closeAsWarning(
          () => meta.close(),
          [],
          "Could not close the Serve registry.",
        );
        throw failure;
      }
      await closeAsWarning(
        () => meta.close(),
        warnings,
        "Could not close the Serve registry.",
      );
      return { ok: true, op, status: "OK", result: result!, warnings };
    } finally {
      lock.release();
    }
  };

const offlineHandler =
  (
    execute: (
      args: Record<string, unknown>,
      warnings: Warning[],
    ) => Promise<object> | object,
  ): ForegroundHandler =>
  async ({ op, input, context, dryRun }, target, _paths, _signal) => {
    const bound = bindContext(target.declaration, context);
    if (!bound.ok) throw new ForgeFailure(bound.error);
    if (bound.context.variant !== "stateless")
      refuse("INPUT_INVALID", "Serve commands are stateless.");
    if (dryRun && target.declaration.effects.length)
      refuse("UNAVAILABLE", "This operation has no dry-run contract");
    if (validateWithSchema(target.inputSchema, input, "redacted").length)
      refuse("INPUT_INVALID", "Invalid serve arguments.");
    const warnings: Warning[] = [];
    const result = await execute(input as Record<string, unknown>, warnings);
    return { ok: true, op, status: "OK", result, warnings };
  };

const deviceAdmin = (approve: boolean | "deny") =>
  handler(async (meta, args) => {
    requireInitialized(meta);
    const project = requireProjectName(stringArg(args, "project"));
    const record = meta.registry.project(project);
    if (!record) refuse("INPUT_INVALID", "Project is not registered");
    const bridge = await import("#serve-bridge");
    if (!approve && record) {
      if (!existsSync(record.path)) return { pending: [], devices: [] };
      const seal = meta.registry.sealFor(project);
      const db = await listingDatabase(record.path);
      try {
        return {
          pending: bridge.pending(db, seal, Date.now()),
          devices: bridge.standaloneDevices(db, seal),
        };
      } finally {
        db.close();
      }
    }
    const stores = await projectStores(meta);
    try {
      const { db, seal } = await stores.open(project);
      const pending = bridge.pending(db, seal, Date.now());
      const id = stringArg(args, "id");
      const request = pending.find((row) => row.id === id);
      if (!request)
        refuse("INPUT_INVALID", "No matching pending device request");
      process.stderr.write(JSON.stringify(request) + "\n");
      return (approve === "deny" ? bridge.deny : bridge.approve)(
        db,
        seal,
        id,
        Date.now(),
      );
    } finally {
      await stores.closeAll();
    }
  });

export const foreground: ReadonlyMap<string, ForegroundHandler> = new Map([
  [
    "serve.init",
    handler((meta) => {
      const adminToken = meta.registry.init();
      return { dataDir: meta.dataDir, adminToken };
    }),
  ],
  [
    "serve.register",
    handler((meta, args) => {
      requireInitialized(meta);
      const project = requireProjectName(stringArg(args, "project"));
      const path = join(meta.dataDir, `${project}.sqlite`);
      const record = meta.registry.register(project, path, Date.now());
      return { project: record.projectId, path: record.path };
    }),
  ],
  [
    "serve.binding-enable",
    handler(async (meta, args) => {
      requireInitialized(meta);
      const project = requireProjectName(stringArg(args, "project"));
      const record = meta.registry.project(project);
      if (!record) return refuse("INPUT_INVALID", "Project is not registered");
      await enableApproval(meta, [record]);
      return { project, path: record.path };
    }),
  ],
  [
    "serve.binding-disable",
    handler((meta, args) => {
      requireInitialized(meta);
      const project = requireProjectName(stringArg(args, "project"));
      const record = meta.registry.project(project);
      if (!record) return refuse("INPUT_INVALID", "Project is not registered");
      meta.registry.setBinding(project, false);
      return { project, path: record.path };
    }),
  ],
  [
    "serve.device-mint",
    handler(async (meta, args, _signal, warnings) => {
      requireInitialized(meta);
      const project = requireProjectName(stringArg(args, "project"));
      if (meta.registry.project(project) === undefined)
        refuse("INPUT_INVALID", "Project is not registered");
      if (
        meta.registry.binding(project) ??
        (process.env.FORGE_BINDING_PROJECTS !== undefined &&
          (await import("#serve-bridge")).needsBinding(process.env, [project]))
      )
        refuse(
          "AUTH_FORBIDDEN",
          "Use forge serve device approve on the server for binding-enabled projects.",
        );
      const stores = await projectStores(meta);
      let result:
        | { id: string; token: string; device: string; expiresAt: number }
        | undefined;
      let failure: unknown;
      let failed = false;
      try {
        const handle = await stores.open(project);
        const issued = await (
          await createServeV3Host()
        ).tokens.issue(
          handle.db,
          handle.seal,
          {
            device: stringArg(args, "device"),
            session: stringArg(args, "session"),
            agent: typeof args.agent === "string" ? args.agent : null,
            harness: typeof args.harness === "string" ? args.harness : null,
            ttlMs: Number(args.ttlMs),
          },
          Date.now(),
        );
        result = {
          id: issued.id,
          token: issued.token,
          device: issued.device,
          expiresAt: issued.expiresAt,
        };
      } catch (error) {
        failed = true;
        failure = error;
      }
      await closeAsWarning(
        () => stores.closeAll(),
        failed ? [] : warnings,
        "Could not close the project database.",
      );
      if (failed) throw failure;
      return result!;
    }),
  ],
  ["serve.device-list", deviceAdmin(false)],
  ["serve.device-approve", deviceAdmin(true)],
  ["serve.device-deny", deviceAdmin("deny")],
  [
    "serve.device-revoke",
    handler(async (meta, args, _signal, warnings) => {
      requireInitialized(meta);
      const project = requireProjectName(stringArg(args, "project"));
      if (meta.registry.project(project) === undefined)
        refuse("INPUT_INVALID", "Project is not registered");
      const stores = await projectStores(meta);
      let result: { revoked: string } | undefined;
      let failure: unknown;
      let failed = false;
      try {
        const handle = await stores.open(project);
        const revoked = (await createServeV3Host()).tokens.revoke(
          handle.db,
          handle.seal,
          stringArg(args, "id"),
          Date.now(),
        );
        result = { revoked: revoked.id };
      } catch (error) {
        failed = true;
        failure = error;
      }
      await closeAsWarning(
        () => stores.closeAll(),
        failed ? [] : warnings,
        "Could not close the project database.",
      );
      if (failed) throw failure;
      return result!;
    }),
  ],
  [
    "serve.start",
    handler(async (meta, args, signal) => {
      requireInitialized(meta);
      const stores = await projectStores(meta);
      const port = typeof args.port === "number" ? args.port : 0;
      const bind = typeof args.bind === "string" ? args.bind : "127.0.0.1";
      let host: V3Host;
      let server: ReturnType<typeof createServeServer>;
      try {
        const selected = bindingProjects(meta);
        if (selected.some((row) => !meta.registry.binding(row.projectId)))
          refuse(
            "INPUT_CONFLICT",
            "Approval settings changed during startup. Retry serve start.",
          );
        await prepareApproval(stores, selected);
        host = await createServeV3Host({
          env: {
            ...process.env,
            FORGE_BINDING_PROJECTS: selected
              .map((row) => row.projectId)
              .join(","),
          },
        });
        server = createServeServer({
          registry: meta.registry,
          projects: stores,
          handler: host.handler,
          tokens: host.tokens,
          sync: host.sync,
          sockets: createWsServerPort({ maxPayload: SYNC_WS_MAX_PAYLOAD }),
          testV3:
            args.testV3 === true || process.env.FORGE_SERVE_TEST_V3 === "1",
        });
      } catch (error) {
        await stores.closeAll().catch(() => undefined);
        throw error;
      }
      let address: Awaited<ReturnType<typeof server.listen>>;
      try {
        address = await server.listen(port, bind);
      } catch (error) {
        try {
          await server.close();
        } catch {
          await host.close().catch(() => undefined);
          throw error;
        }
        await host.close().catch(() => undefined);
        throw error;
      }
      let failure: unknown;
      let failed = false;
      try {
        await waitForServeStop(signal);
      } catch (error) {
        failed = true;
        failure = error;
      }
      try {
        await server.close();
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
        }
      }
      try {
        await host.close();
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
        }
      }
      if (failed) throw failure;
      return { host: address.host, port: address.port };
    }),
  ],
  [
    "serve.backup",
    offlineHandler((args) =>
      backupServeData({
        dataDir: stringArg(args, "dataDir"),
        outDir: stringArg(args, "out"),
        openDatabase: openDatabaseAt,
      }),
    ),
  ],
  [
    "serve.restore",
    offlineHandler(async (args) => {
      const host = await createServeV3Host();
      try {
        return await restoreServeData({
          fromDir: stringArg(args, "from"),
          dataDir: stringArg(args, "dataDir"),
          openDatabase: openDatabaseAt,
          rotateRestoreEpoch: (db) => host.sync.rotateEpoch(db),
        });
      } finally {
        await host.close();
      }
    }),
  ],
]);
