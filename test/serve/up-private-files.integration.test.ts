import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { windowsPrivateFiles } from "../../src/adapters/process/windows-acl.ts";
import { privateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";
import { acquireServeSharedLock } from "../../src/assembly/serve/backup.ts";
import { foreground } from "../../src/assembly/serve/commands.ts";
import manifest from "../../src/blocks/serve/forge.block.json" with { type: "json" };
import upInput from "../../src/blocks/serve/schemas/up-input.json" with { type: "json" };
import { ForgeFailure } from "../../src/contract/failure.ts";
import type { McpCandidate } from "../../src/contract/mcp.ts";
import type {
  InvocationRequest,
  OperationDeclaration,
} from "../../src/generated/types.ts";
import { randomToken, Registry } from "../../src/serve/registry.ts";
import { withoutAgentEnv } from "../support/agent-env.ts";

const upTarget: McpCandidate = {
  op: "serve.up",
  admitted: true,
  declaration: manifest.operations[
    "serve.up"
  ] as unknown as OperationDeclaration,
  docs: { title: "serve.up", summary: "Run serve.up" },
  inputSchema: upInput,
};

function invokeUp(dataDir: string, project = "proj") {
  const request: InvocationRequest = {
    schemaVersion: "forge.invocation/1",
    requestId: "test-serve-up",
    op: "serve.up",
    input: { dataDir, project, port: 0 },
    caller: "human",
    context: {},
  };
  const paths = { root: "", stateRoot: "", manifestRoot: "", deviceRoot: "" };
  return withoutAgentEnv(() =>
    foreground.get("serve.up")!(request, upTarget, paths),
  );
}

function withWideRoot(
  run: (
    root: string,
    data: string,
    native: ReturnType<typeof windowsPrivateFiles>,
  ) => Promise<void>,
) {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-serve-up-acl-"));
    const data = join(root, "data");
    const native = windowsPrivateFiles();
    native.protect(
      root,
      `D:P(A;OICI;FA;;;${native.sid})(A;OICI;0x1301bf;;;AU)`,
    );
    try {
      await run(root, data, native);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function seedInitializedHome(
  data: string,
  native: ReturnType<typeof windowsPrivateFiles>,
) {
  const metaPath = join(data, "serve-meta.sqlite");
  const tokenPath = join(data, "admin.token");
  const token = randomToken("forge_admin_");
  const db = new DatabaseSync(metaPath);
  try {
    const adapter = {
      exec: (sql: string) => {
        db.exec(sql);
      },
      run: (sql: string, params: readonly unknown[] = []) => {
        const result = db.prepare(sql).run(...(params as never[]));
        return {
          changes: Number(result.changes),
          lastInsertRowid: result.lastInsertRowid,
        };
      },
      get: (sql: string, params: readonly unknown[] = []) =>
        (db.prepare(sql).get(...(params as never[])) ?? undefined) as
          Record<string, unknown> | undefined,
      all: (sql: string, params: readonly unknown[] = []) =>
        db.prepare(sql).all(...(params as never[])) as Record<
          string,
          unknown
        >[],
      prepare: () => {
        throw new Error("unused");
      },
      transaction: <T>(body: () => T): T => body(),
    };
    const registry = new Registry(adapter as never);
    registry.init(token);
    registry.register("other", join(data, "other.sqlite"), Date.now());
  } finally {
    db.close();
  }
  writeFileSync(tokenPath, token);
  native.protect(data, `D:P(A;OICI;FA;;;${native.sid})`);
  native.protect(tokenPath, `D:P(A;;FA;;;${native.sid})`);
  return metaPath;
}

test.skipIf(process.platform !== "win32")(
  "serve up protects database files created in a pre-existing wide folder",
  withWideRoot(async (_root, data, native) => {
    mkdirSync(data);
    const failure = await invokeUp(data).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ForgeFailure);
    const message = (failure as ForgeFailure).error.message;
    expect(message).toContain("Failed at start.");
    const guard = privateFileGuard(native, {
      requireOwner: true,
      verifyOnly: true,
    });
    guard.directory(data);
    guard.file(join(data, "admin.token"));
    guard.file(join(data, "serve-meta.sqlite"));
    guard.file(join(data, "serve.lock.sqlite"));
  }),
);

test.skipIf(process.platform !== "win32")(
  "serve up repairs wide database files in an existing home",
  withWideRoot(async (_root, data, native) => {
    mkdirSync(data);
    const metaPath = seedInitializedHome(data, native);
    const lock = await acquireServeSharedLock(data);
    const lockPath = join(data, "serve.lock.sqlite");
    const db = new DatabaseSync(metaPath);
    try {
      native.protect(metaPath, `D:P(A;;FA;;;${native.sid})(A;;FR;;;AU)`);
      native.protect(lockPath, `D:P(A;;FA;;;${native.sid})(A;;FR;;;AU)`);
      const failure = await invokeUp(data, "proj").then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(ForgeFailure);
      expect((failure as ForgeFailure).error.message).toContain(
        "Different project",
      );
      const guard = privateFileGuard(native, {
        requireOwner: true,
        verifyOnly: true,
      });
      guard.file(metaPath);
      guard.file(lockPath);
      db.exec("CREATE TABLE IF NOT EXISTS probe (id INTEGER PRIMARY KEY)");
      db.prepare("INSERT INTO probe (id) VALUES (1)").run();
      expect(db.prepare("SELECT id FROM probe").get()).toEqual({ id: 1 });
    } finally {
      db.close();
      lock.release();
    }
  }),
);

test.skipIf(process.platform !== "win32")(
  "serve up refuses with the ACL helper message when database files cannot be secured",
  withWideRoot(async (_root, data, native) => {
    mkdirSync(data);
    const metaPath = seedInitializedHome(data, native);
    native.protect(metaPath, `D:P(A;;FA;;;${native.sid})(A;;FR;;;AU)`);
    const savedRoot = process.env.SystemRoot;
    delete process.env.SystemRoot;
    try {
      const failure = await invokeUp(data, "proj").then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(ForgeFailure);
      expect((failure as ForgeFailure).error.message).toContain(
        "Private ACL application or verification failed",
      );
    } finally {
      if (savedRoot !== undefined) process.env.SystemRoot = savedRoot;
    }
  }),
);
