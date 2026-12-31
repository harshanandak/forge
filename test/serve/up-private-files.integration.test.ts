import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { windowsPrivateFiles } from "../../src/adapters/process/windows-acl.ts";
import { sddlTrustees } from "../../src/adapters/store-sqlite/private-acl.ts";
import { privateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";
import { reservePrivateFile } from "../../src/adapters/store-sqlite/file-ops.ts";
import {
  acquireServeSharedLock,
  backupServeData,
  restoreServeData,
} from "../../src/assembly/serve/backup.ts";
import {
  foreground,
  secureServeUpHome,
  openDatabaseAt,
} from "../../src/assembly/serve/commands.ts";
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

setDefaultTimeout(30000);

const upTarget: McpCandidate = {
  op: "serve.up",
  admitted: true,
  declaration: manifest.operations[
    "serve.up"
  ] as unknown as OperationDeclaration,
  docs: { title: "serve.up", summary: "Run serve.up" },
  inputSchema: upInput,
};

function invokeUp(dataDir: string, project = "proj", port = 0) {
  const request: InvocationRequest = {
    schemaVersion: "forge.invocation/1",
    requestId: "test-serve-up",
    op: "serve.up",
    input: { dataDir, project, port },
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
  ) => Promise<void> | void,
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

function seedRegistry(data: string) {
  const metaPath = join(data, "serve-meta.sqlite");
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
  return { metaPath, token };
}

function seedInitializedHome(
  data: string,
  native: ReturnType<typeof windowsPrivateFiles>,
) {
  const { metaPath, token } = seedRegistry(data);
  const tokenPath = join(data, "admin.token");
  writeFileSync(tokenPath, token);
  native.protect(data, `D:P(A;OICI;FA;;;${native.sid})`);
  native.protect(tokenPath, `D:P(A;;FA;;;${native.sid})`);
  return metaPath;
}

test.skipIf(process.platform !== "win32")(
  "serve up protects database files created in a pre-existing wide folder",
  withWideRoot(async (_root, data, native) => {
    mkdirSync(data);
    const blocker = createServer();
    blocker.listen({ host: "127.0.0.1", port: 0, exclusive: true });
    await once(blocker, "listening");
    try {
      const address = blocker.address();
      if (address === null || typeof address === "string")
        throw new Error("Expected TCP address");
      const failure = await invokeUp(data, "proj", address.port).then(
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
    } finally {
      await new Promise<void>((resolveClose, rejectClose) =>
        blocker.close((error) => (error ? rejectClose(error) : resolveClose())),
      );
    }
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
  "serve up refuses with a fixed message without paths when database files cannot be secured",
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
      const message = (failure as ForgeFailure).error.message;
      expect(message).toContain(
        "The Serve home folder could not be made private.",
      );
      expect(message).toContain("SystemRoot is not set");
      expect(message).not.toContain(data);
      expect(message).not.toContain(metaPath);
    } finally {
      if (savedRoot !== undefined) process.env.SystemRoot = savedRoot;
    }
  }),
);

test.skipIf(process.platform !== "win32")(
  "serve up refuses a hard-linked database without changing either name",
  withWideRoot(async (root, data, native) => {
    mkdirSync(data);
    const metaPath = seedInitializedHome(data, native);
    const outsidePath = join(root, "outside.sqlite");
    linkSync(metaPath, outsidePath);
    const wide = `D:P(A;;FA;;;${native.sid})(A;;FR;;;AU)`;
    native.protect(metaPath, wide);
    const beforeMeta = native.read(metaPath);
    const beforeOutside = native.read(outsidePath);
    const failure = await invokeUp(data, "proj").then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ForgeFailure);
    const message = (failure as ForgeFailure).error.message;
    expect(message).toContain(
      "The Serve home folder could not be made private.",
    );
    expect(message).not.toContain(data);
    expect(message).not.toContain(metaPath);
    expect(message).not.toContain(outsidePath);
    expect(native.read(metaPath)).toBe(beforeMeta);
    expect(native.read(outsidePath)).toBe(beforeOutside);
  }),
);

test.skipIf(process.platform !== "win32")(
  "serve up refuses a database owned by another account without hardening it",
  withWideRoot((root, data, native) => {
    mkdirSync(data);
    const metaPath = seedInitializedHome(data, native);
    const wide = `D:P(A;;FA;;;${native.sid})(A;;FR;;;AU)`;
    native.protect(metaPath, wide);
    const beforeMeta = native.read(metaPath);
    const windowsAclPath = fileURLToPath(
      new URL("../../src/adapters/process/windows-acl.ts", import.meta.url),
    );
    const privateAclPath = fileURLToPath(
      new URL(
        "../../src/adapters/store-sqlite/private-acl.ts",
        import.meta.url,
      ),
    );
    const commandsPath = new URL(
      "../../src/assembly/serve/commands.ts",
      import.meta.url,
    ).href;
    const manifestPath = new URL(
      "../../src/blocks/serve/forge.block.json",
      import.meta.url,
    ).href;
    const schemaPath = new URL(
      "../../src/blocks/serve/schemas/up-input.json",
      import.meta.url,
    ).href;
    const agentEnvPath = new URL("../support/agent-env.ts", import.meta.url)
      .href;
    const script = `
      import { mock } from "bun:test";
      import assert from "node:assert/strict";
      const data = ${JSON.stringify(data)};
      const root = ${JSON.stringify(root)};
      const metaPath = ${JSON.stringify(metaPath)};
      const wide = ${JSON.stringify(wide)};
      let hardenCalls = 0;
      let protectCalls = 0;
      const fakeNative = {
        sid: "S-1-5-21-1-1-1-1001",
        owner: (path) =>
          path === metaPath
            ? "S-1-5-21-999-999-999-999"
            : "S-1-5-21-1-1-1-1001",
        read: (path) =>
          path === metaPath
            ? wide
            : "D:P(A;OICI;FA;;;S-1-5-21-1-1-1-1001)",
        protect: () => {
          protectCalls += 1;
          throw new Error("unexpected protect");
        },
      };
      mock.module(${JSON.stringify(windowsAclPath)}, () => ({
        windowsPrivateFiles: () => fakeNative,
      }));
      mock.module(${JSON.stringify(privateAclPath)}, () => ({
        hardenPrivatePaths: async () => {
          hardenCalls += 1;
          throw new Error("unexpected hardenPrivatePaths");
        },
      }));
      const { foreground } = await import(${JSON.stringify(commandsPath)});
      const { default: manifest } = await import(${JSON.stringify(manifestPath)}, { with: { type: "json" } });
      const { default: upInput } = await import(${JSON.stringify(schemaPath)}, { with: { type: "json" } });
      const { withoutAgentEnv } = await import(${JSON.stringify(agentEnvPath)});
      const target = {
        op: "serve.up",
        admitted: true,
        declaration: manifest.operations["serve.up"],
        docs: { title: "serve.up", summary: "Run serve.up" },
        inputSchema: upInput,
      };
      const request = {
        schemaVersion: "forge.invocation/1",
        requestId: "test-serve-up-db-owner",
        op: "serve.up",
        input: { dataDir: data, project: "proj", port: 0 },
        caller: "human",
        context: {},
      };
      const paths = { root: "", stateRoot: "", manifestRoot: "", deviceRoot: "" };
      let failure;
      try {
        await withoutAgentEnv(() => foreground.get("serve.up")(request, target, paths));
      } catch (error) {
        failure = error;
      }
      assert.ok(failure?.error, "expected ForgeFailure");
      const message = failure.error.message;
      assert.equal(failure.error.code, "UNAVAILABLE");
      assert.match(message, /The Serve home folder could not be made private\\./);
      assert.equal(message.includes(data), false, message);
      assert.equal(message.includes(root), false, message);
      assert.equal(protectCalls, 0);
      assert.equal(hardenCalls, 0);
    `;
    const result = spawnSync(process.execPath, ["--eval", script], {
      encoding: "utf8",
      timeout: 15000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(native.read(metaPath)).toBe(beforeMeta);
  }),
);

test.skipIf(process.platform !== "win32")(
  "serve up refuses a home without admin.token and a hard-linked database without changing folder or file access",
  withWideRoot(async (root, data, native) => {
    mkdirSync(data);
    native.protect(
      data,
      `D:P(A;OICI;FA;;;${native.sid})(A;OICI;0x1301bf;;;AU)`,
    );
    const { metaPath } = seedRegistry(data);
    const outsidePath = join(root, "outside.sqlite");
    linkSync(metaPath, outsidePath);
    const beforeData = native.read(data);
    const beforeMeta = native.read(metaPath);
    const beforeOutside = native.read(outsidePath);
    const failure = await invokeUp(data, "proj").then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ForgeFailure);
    const message = (failure as ForgeFailure).error.message;
    expect(message).toContain(
      "The Serve home folder could not be made private.",
    );
    expect(message).not.toContain(data);
    expect(message).not.toContain(metaPath);
    expect(message).not.toContain(outsidePath);
    expect(native.read(data)).toBe(beforeData);
    expect(native.read(metaPath)).toBe(beforeMeta);
    expect(native.read(outsidePath)).toBe(beforeOutside);
  }),
);

test.skipIf(process.platform !== "win32")(
  "serve up refuses a home without admin.token and a database owned by another account without changing folder or file access",
  withWideRoot((root, data, native) => {
    mkdirSync(data);
    const wideDir = `D:P(A;OICI;FA;;;${native.sid})(A;OICI;0x1301bf;;;AU)`;
    native.protect(data, wideDir);
    const { metaPath } = seedRegistry(data);
    const beforeData = native.read(data);
    const beforeMeta = native.read(metaPath);
    const windowsAclPath = fileURLToPath(
      new URL("../../src/adapters/process/windows-acl.ts", import.meta.url),
    );
    const privateAclPath = fileURLToPath(
      new URL(
        "../../src/adapters/store-sqlite/private-acl.ts",
        import.meta.url,
      ),
    );
    const commandsPath = new URL(
      "../../src/assembly/serve/commands.ts",
      import.meta.url,
    ).href;
    const manifestPath = new URL(
      "../../src/blocks/serve/forge.block.json",
      import.meta.url,
    ).href;
    const schemaPath = new URL(
      "../../src/blocks/serve/schemas/up-input.json",
      import.meta.url,
    ).href;
    const agentEnvPath = new URL("../support/agent-env.ts", import.meta.url)
      .href;
    const script = `
      import { mock } from "bun:test";
      import assert from "node:assert/strict";
      const data = ${JSON.stringify(data)};
      const root = ${JSON.stringify(root)};
      const metaPath = ${JSON.stringify(metaPath)};
      const beforeData = ${JSON.stringify(beforeData)};
      const beforeMeta = ${JSON.stringify(beforeMeta)};
      let hardenCalls = 0;
      let protectCalls = 0;
      const fakeNative = {
        sid: "S-1-5-21-1-1-1-1001",
        owner: (path) =>
          path === metaPath
            ? "S-1-5-21-999-999-999-999"
            : "S-1-5-21-1-1-1-1001",
        read: (path) => (path === metaPath ? beforeMeta : beforeData),
        protect: () => {
          protectCalls += 1;
          throw new Error("unexpected protect");
        },
      };
      mock.module(${JSON.stringify(windowsAclPath)}, () => ({
        windowsPrivateFiles: () => fakeNative,
      }));
      mock.module(${JSON.stringify(privateAclPath)}, () => ({
        hardenPrivatePaths: async () => {
          hardenCalls += 1;
          throw new Error("unexpected hardenPrivatePaths");
        },
      }));
      const { foreground } = await import(${JSON.stringify(commandsPath)});
      const { default: manifest } = await import(${JSON.stringify(manifestPath)}, { with: { type: "json" } });
      const { default: upInput } = await import(${JSON.stringify(schemaPath)}, { with: { type: "json" } });
      const { withoutAgentEnv } = await import(${JSON.stringify(agentEnvPath)});
      const target = {
        op: "serve.up",
        admitted: true,
        declaration: manifest.operations["serve.up"],
        docs: { title: "serve.up", summary: "Run serve.up" },
        inputSchema: upInput,
      };
      const request = {
        schemaVersion: "forge.invocation/1",
        requestId: "test-serve-up-no-token-db-owner",
        op: "serve.up",
        input: { dataDir: data, project: "proj", port: 0 },
        caller: "human",
        context: {},
      };
      const paths = { root: "", stateRoot: "", manifestRoot: "", deviceRoot: "" };
      let failure;
      try {
        await withoutAgentEnv(() => foreground.get("serve.up")(request, target, paths));
      } catch (error) {
        failure = error;
      }
      assert.ok(failure?.error, "expected ForgeFailure");
      const message = failure.error.message;
      assert.equal(failure.error.code, "UNAVAILABLE");
      assert.match(message, /The Serve home folder could not be made private\\./);
      assert.equal(message.includes(data), false, message);
      assert.equal(message.includes(root), false, message);
      assert.equal(protectCalls, 0);
      assert.equal(hardenCalls, 0);
    `;
    const result = spawnSync(process.execPath, ["--eval", script], {
      encoding: "utf8",
      timeout: 15000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(native.read(data)).toBe(beforeData);
    expect(native.read(metaPath)).toBe(beforeMeta);
  }),
);

test.skipIf(process.platform !== "win32")(
  "serve up repairs a plain wide home without admin.token",
  withWideRoot(async (_root, data, native) => {
    mkdirSync(data);
    native.protect(
      data,
      `D:P(A;OICI;FA;;;${native.sid})(A;OICI;0x1301bf;;;AU)`,
    );
    const { metaPath } = seedRegistry(data);
    native.protect(metaPath, `D:P(A;;FA;;;${native.sid})(A;;FR;;;AU)`);
    const guard = privateFileGuard(native, {
      requireOwner: true,
      verifyOnly: true,
    });
    expect(() => guard.directory(data)).toThrow();
    expect(() => guard.file(metaPath)).toThrow();
    const failure = await invokeUp(data).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ForgeFailure);
    expect((failure as ForgeFailure).error.message).toContain(
      "Restore your private copy of admin.token",
    );
    guard.directory(data);
    guard.file(metaPath);
  }),
);

test.skipIf(process.platform !== "win32")(
  "serve up omits the folder path when the home folder guard rejects an untrusted owner",
  () => {
    const root = mkdtempSync(join(tmpdir(), "forge-serve-up-owner-"));
    const data = join(root, "data");
    mkdirSync(data);
    try {
      const windowsAclPath = fileURLToPath(
        new URL("../../src/adapters/process/windows-acl.ts", import.meta.url),
      );
      const privateFilesPath = new URL(
        "../../src/adapters/store-sqlite/private-files.ts",
        import.meta.url,
      ).href;
      const commandsPath = new URL(
        "../../src/assembly/serve/commands.ts",
        import.meta.url,
      ).href;
      const manifestPath = new URL(
        "../../src/blocks/serve/forge.block.json",
        import.meta.url,
      ).href;
      const schemaPath = new URL(
        "../../src/blocks/serve/schemas/up-input.json",
        import.meta.url,
      ).href;
      const agentEnvPath = new URL("../support/agent-env.ts", import.meta.url)
        .href;
      const script = `
        import { mock } from "bun:test";
        import assert from "node:assert/strict";
        const data = ${JSON.stringify(data)};
        const root = ${JSON.stringify(root)};
        const fakeNative = {
          sid: "S-1-5-21-1-1-1-1001",
          owner: () => "S-1-5-21-999-999-999-999",
          read: () => "D:P(A;OICI;FA;;;S-1-5-21-1-1-1-1001)",
          protect: () => { throw new Error("unexpected protect"); },
        };
        mock.module(${JSON.stringify(windowsAclPath)}, () => ({
          windowsPrivateFiles: () => fakeNative,
        }));
        const { privateFileGuard } = await import(${JSON.stringify(privateFilesPath)});
        assert.throws(
          () => privateFileGuard(fakeNative, { requireOwner: true }).directory(data),
          (error) => error instanceof Error && error.message.includes(data),
        );
        const { foreground } = await import(${JSON.stringify(commandsPath)});
        const { default: manifest } = await import(${JSON.stringify(manifestPath)}, { with: { type: "json" } });
        const { default: upInput } = await import(${JSON.stringify(schemaPath)}, { with: { type: "json" } });
        const { withoutAgentEnv } = await import(${JSON.stringify(agentEnvPath)});
        const target = {
          op: "serve.up",
          admitted: true,
          declaration: manifest.operations["serve.up"],
          docs: { title: "serve.up", summary: "Run serve.up" },
          inputSchema: upInput,
        };
        const request = {
          schemaVersion: "forge.invocation/1",
          requestId: "test-serve-up-owner",
          op: "serve.up",
          input: { dataDir: data, project: "proj", port: 0 },
          caller: "human",
          context: {},
        };
        const paths = { root: "", stateRoot: "", manifestRoot: "", deviceRoot: "" };
        let failure;
        try {
          await withoutAgentEnv(() => foreground.get("serve.up")(request, target, paths));
        } catch (error) {
          failure = error;
        }
        assert.ok(failure?.error, "expected ForgeFailure");
        const message = failure.error.message;
        assert.equal(failure.error.code, "UNAVAILABLE");
        assert.match(message, /The Serve home folder could not be made private\\./);
        assert.match(message, /not owned by you/);
        assert.equal(message.includes(data), false, message);
        assert.equal(message.includes(root), false, message);
      `;
      const result = spawnSync(process.execPath, ["--eval", script], {
        encoding: "utf8",
        timeout: 15000,
      });
      expect(result.status, result.stderr).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "win32")(
  "making a pre-existing wide folder private changes access on its existing contents",
  withWideRoot((_root, data, native) => {
    const sub = join(data, "sub");
    const file = join(data, "notes.txt");
    const nested = join(sub, "doc.txt");
    mkdirSync(sub, { recursive: true });
    writeFileSync(file, "hello");
    writeFileSync(nested, "world");
    const beforeData = native.read(data);
    const beforeFile = native.read(file);
    const beforeSub = native.read(sub);
    privateFileGuard(native, { requireOwner: true }).directory(data);
    expect(native.read(data)).not.toBe(beforeData);
    expect(
      sddlTrustees(native.sid).map((trustee) => `D:P(A;OICI;FA;;;${trustee})`),
    ).toContain(native.read(data));
    expect(native.read(file)).not.toBe(beforeFile);
    expect(native.read(sub)).not.toBe(beforeSub);
  }),
);

test("serve up refuses a non-empty folder without Forge home files before changing it", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-serve-up-nonempty-"));
  const data = join(root, "data");
  const sub = join(data, "sub");
  const file = join(data, "notes.txt");
  const nested = join(sub, "doc.txt");
  try {
    const native =
      process.platform === "win32" ? windowsPrivateFiles() : undefined;
    native?.protect(
      root,
      `D:P(A;OICI;FA;;;${native.sid})(A;OICI;0x1301bf;;;AU)`,
    );
    mkdirSync(sub, { recursive: true });
    if (!native) chmodSync(data, 0o755);
    writeFileSync(file, "hello");
    writeFileSync(nested, "world");
    const beforeMode = statSync(data).mode;
    const beforeAcls = native
      ? {
          data: native.read(data),
          file: native.read(file),
          sub: native.read(sub),
          nested: native.read(nested),
        }
      : undefined;
    const failure = await invokeUp(data).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ForgeFailure);
    const message = (failure as ForgeFailure).error.message;
    expect(message).toContain("not empty");
    expect(message).toContain("new or empty folder");
    expect(message).not.toContain(data);
    expect(message).not.toContain(root);
    expect(readdirSync(data).sort()).toEqual(["notes.txt", "sub"]);
    if (native && beforeAcls) {
      expect(native.read(data)).toBe(beforeAcls.data);
      expect(native.read(file)).toBe(beforeAcls.file);
      expect(native.read(sub)).toBe(beforeAcls.sub);
      expect(native.read(nested)).toBe(beforeAcls.nested);
    } else expect(statSync(data).mode).toBe(beforeMode);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("serve up still accepts a restored home without admin.token", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-serve-up-restored-"));
  const data = join(root, "data");
  try {
    const native =
      process.platform === "win32" ? windowsPrivateFiles() : undefined;
    native?.protect(
      root,
      `D:P(A;OICI;FA;;;${native.sid})(A;OICI;0x1301bf;;;AU)`,
    );
    mkdirSync(data, { mode: 0o700 });
    const { metaPath } = seedRegistry(data);
    if (!native) chmodSync(metaPath, 0o600);
    const failure = await invokeUp(data).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ForgeFailure);
    expect((failure as ForgeFailure).error.message).toContain(
      "Restore your private copy of admin.token",
    );
    if (native) {
      const guard = privateFileGuard(native, {
        requireOwner: true,
        verifyOnly: true,
      });
      guard.directory(data);
      guard.file(metaPath);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")(
  "serve up leaves an empty shared Unix folder untouched",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-serve-up-empty-unix-"));
    const data = join(root, "data");
    try {
      mkdirSync(data);
      chmodSync(data, 0o755);
      const failure = await invokeUp(data).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(ForgeFailure);
      const message = (failure as ForgeFailure).error.message;
      expect(message).toContain("Failed at open home.");
      expect(message).toContain("chmod 700");
      expect(readdirSync(data)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "win32")(
  "serve up repairs a wide project database and its side files with admin.token",
  withWideRoot(async (_root, data, native) => {
    mkdirSync(data);
    seedInitializedHome(data, native);
    const wide = `D:P(A;;FA;;;${native.sid})(A;;FR;;;AU)`;
    const files = [
      join(data, "other.sqlite"),
      join(data, "other.sqlite-wal"),
      join(data, "other.sqlite-shm"),
      join(data, "other.sqlite-journal"),
      join(data, "admin.token.00000000-0000-4000-8000-000000000001.tmp"),
    ];
    for (const file of files) {
      writeFileSync(file, "x");
      native.protect(file, wide);
    }
    const guard = privateFileGuard(native, {
      requireOwner: true,
      verifyOnly: true,
    });
    for (const file of files) expect(() => guard.file(file)).toThrow();
    const failure = await invokeUp(data, "proj").then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ForgeFailure);
    expect((failure as ForgeFailure).error.message).toContain(
      "Different project",
    );
    for (const file of files) guard.file(file);
  }),
);

test.skipIf(process.platform !== "win32")(
  "serve up repairs a wide project database and its side files without admin.token",
  withWideRoot(async (_root, data, native) => {
    mkdirSync(data);
    const wideDir = `D:P(A;OICI;FA;;;${native.sid})(A;OICI;0x1301bf;;;AU)`;
    native.protect(data, wideDir);
    const { metaPath } = seedRegistry(data);
    const wide = `D:P(A;;FA;;;${native.sid})(A;;FR;;;AU)`;
    const files = [
      metaPath,
      join(data, "other.sqlite"),
      join(data, "other.sqlite-wal"),
      join(data, "other.sqlite-shm"),
    ];
    for (const file of files) {
      if (file !== metaPath) writeFileSync(file, "x");
      native.protect(file, wide);
    }
    const guard = privateFileGuard(native, {
      requireOwner: true,
      verifyOnly: true,
    });
    expect(() => guard.directory(data)).toThrow();
    for (const file of files) expect(() => guard.file(file)).toThrow();
    const failure = await invokeUp(data, "proj").then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ForgeFailure);
    expect((failure as ForgeFailure).error.message).toContain(
      "Restore your private copy of admin.token",
    );
    guard.directory(data);
    for (const file of files) guard.file(file);
  }),
);

test.skipIf(process.platform !== "win32")(
  "serve up repairs restored project databases across the restore steps",
  withWideRoot(async (root, data, native) => {
    const source = join(root, "source");
    const backup = join(root, "backup");
    mkdirSync(source);
    const { token } = seedRegistry(source);
    const sourceProject = join(source, "other.sqlite");
    const db = new DatabaseSync(sourceProject);
    db.exec("CREATE TABLE probe (id INTEGER PRIMARY KEY)");
    db.prepare("INSERT INTO probe (id) VALUES (7)").run();
    db.close();
    await backupServeData({
      dataDir: source,
      outDir: backup,
      openDatabase: openDatabaseAt,
    });
    mkdirSync(data);
    native.protect(
      data,
      `D:P(A;OICI;FA;;;${native.sid})(A;OICI;0x1301bf;;;AU)`,
    );
    await restoreServeData({
      fromDir: backup,
      dataDir: data,
      openDatabase: openDatabaseAt,
    });
    const wide = `D:P(A;;FA;;;${native.sid})(A;;FR;;;AU)`;
    const restoredProject = join(data, "other.sqlite");
    native.protect(restoredProject, wide);
    native.protect(join(data, "serve-meta.sqlite"), wide);
    const guard = privateFileGuard(native, {
      requireOwner: true,
      verifyOnly: true,
    });
    expect(() => guard.directory(data)).toThrow();
    expect(() => guard.file(restoredProject)).toThrow();
    const first = await invokeUp(data, "other").then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(first).toBeInstanceOf(ForgeFailure);
    expect((first as ForgeFailure).error.message).toContain(
      "Restore your private copy of admin.token",
    );
    guard.directory(data);
    guard.file(join(data, "serve-meta.sqlite"));
    guard.file(join(data, "serve.lock.sqlite"));
    guard.file(restoredProject);
    const tokenPath = join(data, "admin.token");
    writeFileSync(tokenPath, token);
    guard.file(tokenPath);
    const blocker = createServer();
    blocker.listen({ host: "127.0.0.1", port: 0, exclusive: true });
    await once(blocker, "listening");
    try {
      const address = blocker.address();
      if (address === null || typeof address === "string")
        throw new Error("Expected TCP address");
      const second = await invokeUp(data, "other", address.port).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(second).toBeInstanceOf(ForgeFailure);
      expect((second as ForgeFailure).error.message).toContain(
        "Failed at start.",
      );
      guard.directory(data);
      guard.file(tokenPath);
      guard.file(join(data, "serve-meta.sqlite"));
      guard.file(join(data, "serve.lock.sqlite"));
      guard.file(restoredProject);
    } finally {
      await new Promise<void>((resolveClose, rejectClose) =>
        blocker.close((error) => (error ? rejectClose(error) : resolveClose())),
      );
    }
  }),
);

test.skipIf(process.platform !== "win32")(
  "serve up refuses a hard-linked project database without changing folder or file access",
  withWideRoot(async (root, data, native) => {
    mkdirSync(data);
    const wideDir = `D:P(A;OICI;FA;;;${native.sid})(A;OICI;0x1301bf;;;AU)`;
    native.protect(data, wideDir);
    const { metaPath } = seedRegistry(data);
    const projectPath = join(data, "other.sqlite");
    const walPath = join(data, "other.sqlite-wal");
    const outsidePath = join(root, "outside.sqlite-wal");
    writeFileSync(projectPath, "p");
    writeFileSync(walPath, "w");
    linkSync(walPath, outsidePath);
    const wide = `D:P(A;;FA;;;${native.sid})(A;;FR;;;AU)`;
    native.protect(metaPath, wide);
    native.protect(projectPath, wide);
    native.protect(walPath, wide);
    const beforeData = native.read(data);
    const beforeMeta = native.read(metaPath);
    const beforeProject = native.read(projectPath);
    const beforeWal = native.read(walPath);
    const beforeOutside = native.read(outsidePath);
    const failure = await invokeUp(data, "proj").then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ForgeFailure);
    const message = (failure as ForgeFailure).error.message;
    expect(message).toContain(
      "The Serve home folder could not be made private.",
    );
    expect(message).not.toContain(data);
    expect(message).not.toContain(walPath);
    expect(message).not.toContain(outsidePath);
    expect(native.read(data)).toBe(beforeData);
    expect(native.read(metaPath)).toBe(beforeMeta);
    expect(native.read(projectPath)).toBe(beforeProject);
    expect(native.read(walPath)).toBe(beforeWal);
    expect(native.read(outsidePath)).toBe(beforeOutside);
  }),
);

test.skipIf(process.platform !== "win32")(
  "serve up treats a database with an invalid project name as non-Forge content",
  withWideRoot(async (root, data, native) => {
    const solo = join(root, "solo");
    mkdirSync(solo);
    const soloBad = join(solo, "BadName.sqlite");
    writeFileSync(soloBad, "x");
    const beforeSoloDir = native.read(solo);
    const beforeSoloFile = native.read(soloBad);
    const soloFailure = await invokeUp(solo, "proj").then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(soloFailure).toBeInstanceOf(ForgeFailure);
    expect((soloFailure as ForgeFailure).error.message).toContain("not empty");
    expect((soloFailure as ForgeFailure).error.message).toContain(
      "new or empty folder",
    );
    expect(native.read(solo)).toBe(beforeSoloDir);
    expect(native.read(soloBad)).toBe(beforeSoloFile);

    mkdirSync(data);
    seedInitializedHome(data, native);
    const wide = `D:P(A;;FA;;;${native.sid})(A;;FR;;;AU)`;
    const invalidFiles = [
      join(data, "bad$name.sqlite"),
      join(data, "bad..name.sqlite"),
    ];
    for (const file of invalidFiles) {
      writeFileSync(file, "x");
      native.protect(file, wide);
    }
    const beforeInvalid = invalidFiles.map((file) => native.read(file));
    const failure = await invokeUp(data, "proj").then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ForgeFailure);
    expect((failure as ForgeFailure).error.message).toContain(
      "Different project",
    );
    expect(invalidFiles.map((file) => native.read(file))).toEqual(
      beforeInvalid,
    );
  }),
);

test.skipIf(process.platform !== "win32")(
  "new project database and side files created in a private home inherit private access",
  withWideRoot((_root, data, native) => {
    mkdirSync(data);
    native.protect(data, `D:P(A;OICI;FA;;;${native.sid})`);
    const projectPath = join(data, "other.sqlite");
    reservePrivateFile(projectPath);
    const db = new DatabaseSync(projectPath);
    try {
      db.exec("PRAGMA journal_mode=WAL");
      db.exec("CREATE TABLE probe (id INTEGER PRIMARY KEY)");
      db.prepare("INSERT INTO probe (id) VALUES (1)").run();
      const guard = privateFileGuard(native, {
        requireOwner: true,
        verifyOnly: true,
      });
      guard.file(projectPath);
      guard.file(`${projectPath}-wal`);
      guard.file(`${projectPath}-shm`);
    } finally {
      db.close();
    }
  }),
);

test("serve up refuses a symbolic link --data-dir without touching empty or non-empty targets", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-serve-up-symlink-"));
  try {
    const native =
      process.platform === "win32" ? windowsPrivateFiles() : undefined;
    native?.protect(
      root,
      `D:P(A;OICI;FA;;;${native.sid})(A;OICI;0x1301bf;;;AU)`,
    );
    for (const hasContent of [false, true]) {
      const label = hasContent ? "filled" : "empty";
      const target = join(root, `target-${label}`);
      const link = join(root, `link-${label}`);
      mkdirSync(target);
      if (!native) chmodSync(target, 0o755);
      const note = join(target, "notes.txt");
      if (hasContent) writeFileSync(note, "hello");
      try {
        symlinkSync(
          target,
          link,
          process.platform === "win32" ? "dir" : undefined,
        );
      } catch (error) {
        if (
          process.platform === "win32" &&
          ["EPERM", "EACCES"].includes(
            (error as NodeJS.ErrnoException).code ?? "",
          )
        )
          return;
        throw error;
      }
      const beforeMode = statSync(target).mode;
      const beforeAcls = native
        ? {
            dir: native.read(target),
            file: hasContent ? native.read(note) : undefined,
          }
        : undefined;
      const beforeEntries = readdirSync(target).sort();
      const failure = await invokeUp(link).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(ForgeFailure);
      const err = (failure as ForgeFailure).error;
      expect(err.code).toBe("UNAVAILABLE");
      expect(err.message).toContain(
        "The Serve home folder could not be made private.",
      );
      expect(err.message).not.toContain(link);
      expect(err.message).not.toContain(target);
      expect(readdirSync(target).sort()).toEqual(beforeEntries);
      if (native && beforeAcls) {
        expect(native.read(target)).toBe(beforeAcls.dir);
        if (hasContent && beforeAcls.file !== undefined)
          expect(native.read(note)).toBe(beforeAcls.file);
      } else expect(statSync(target).mode).toBe(beforeMode);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "win32")(
  "serve up refuses a database that gains a second name before repair without changing its access",
  withWideRoot((root, data, native) => {
    mkdirSync(data);
    const wideDir = `D:P(A;OICI;FA;;;${native.sid})(A;OICI;0x1301bf;;;AU)`;
    native.protect(data, wideDir);
    const { metaPath } = seedRegistry(data);
    const outsidePath = join(root, "outside.sqlite");
    const beforeData = native.read(data);
    const beforeMeta = native.read(metaPath);
    const windowsAclPath = fileURLToPath(
      new URL("../../src/adapters/process/windows-acl.ts", import.meta.url),
    );
    const privateAclPath = fileURLToPath(
      new URL(
        "../../src/adapters/store-sqlite/private-acl.ts",
        import.meta.url,
      ),
    );
    const commandsPath = new URL(
      "../../src/assembly/serve/commands.ts",
      import.meta.url,
    ).href;
    const manifestPath = new URL(
      "../../src/blocks/serve/forge.block.json",
      import.meta.url,
    ).href;
    const schemaPath = new URL(
      "../../src/blocks/serve/schemas/up-input.json",
      import.meta.url,
    ).href;
    const agentEnvPath = new URL("../support/agent-env.ts", import.meta.url)
      .href;
    const script = `
      import { mock } from "bun:test";
      import assert from "node:assert/strict";
      import { linkSync } from "node:fs";
      const data = ${JSON.stringify(data)};
      const root = ${JSON.stringify(root)};
      const metaPath = ${JSON.stringify(metaPath)};
      const outsidePath = ${JSON.stringify(outsidePath)};
      const beforeData = ${JSON.stringify(beforeData)};
      const beforeMeta = ${JSON.stringify(beforeMeta)};
      let dirAcl = beforeData;
      let hardenCalls = 0;
      const protectedPaths = [];
      const fakeNative = {
        sid: "S-1-5-21-1-1-1-1001",
        owner: () => "S-1-5-21-1-1-1-1001",
        read: (path) => (path === data ? dirAcl : beforeMeta),
        protect: (path, sddl) => {
          protectedPaths.push(path);
          if (path === data) {
            dirAcl = sddl;
            linkSync(metaPath, outsidePath);
          }
        },
      };
      mock.module(${JSON.stringify(windowsAclPath)}, () => ({
        windowsPrivateFiles: () => fakeNative,
      }));
      mock.module(${JSON.stringify(privateAclPath)}, () => ({
        hardenPrivatePaths: async () => {
          hardenCalls += 1;
          throw new Error("unexpected hardenPrivatePaths");
        },
      }));
      const { foreground } = await import(${JSON.stringify(commandsPath)});
      const { default: manifest } = await import(${JSON.stringify(manifestPath)}, { with: { type: "json" } });
      const { default: upInput } = await import(${JSON.stringify(schemaPath)}, { with: { type: "json" } });
      const { withoutAgentEnv } = await import(${JSON.stringify(agentEnvPath)});
      const target = {
        op: "serve.up",
        admitted: true,
        declaration: manifest.operations["serve.up"],
        docs: { title: "serve.up", summary: "Run serve.up" },
        inputSchema: upInput,
      };
      const request = {
        schemaVersion: "forge.invocation/1",
        requestId: "test-serve-up-race-link",
        op: "serve.up",
        input: { dataDir: data, project: "proj", port: 0 },
        caller: "human",
        context: {},
      };
      const paths = { root: "", stateRoot: "", manifestRoot: "", deviceRoot: "" };
      let failure;
      try {
        await withoutAgentEnv(() => foreground.get("serve.up")(request, target, paths));
      } catch (error) {
        failure = error;
      }
      assert.ok(failure?.error, "expected ForgeFailure");
      const message = failure.error.message;
      assert.equal(failure.error.code, "UNAVAILABLE");
      assert.match(message, /The Serve home folder could not be made private\\./);
      assert.equal(message.includes(data), false, message);
      assert.equal(message.includes(root), false, message);
      assert.deepEqual(protectedPaths, [data]);
      assert.equal(hardenCalls, 0);
    `;
    const result = spawnSync(process.execPath, ["--eval", script], {
      encoding: "utf8",
      timeout: 15000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(native.read(metaPath)).toBe(beforeMeta);
    expect(native.read(outsidePath)).toBe(beforeMeta);
  }),
);

test.skipIf(process.platform !== "win32")(
  "serve up accepts and repairs capital-letter home files on Windows",
  withWideRoot(async (_root, data, native) => {
    mkdirSync(data);
    const wideDir = `D:P(A;OICI;FA;;;${native.sid})(A;OICI;0x1301bf;;;AU)`;
    native.protect(data, wideDir);
    const { metaPath } = seedRegistry(data);
    const upperMeta = join(data, "SERVE-META.SQLITE");
    renameSync(metaPath, upperMeta);
    const lock = await acquireServeSharedLock(data);
    lock.release();
    const upperLock = join(data, "SERVE.LOCK.SQLITE");
    renameSync(join(data, "serve.lock.sqlite"), upperLock);
    const wide = `D:P(A;;FA;;;${native.sid})(A;;FR;;;AU)`;
    const files = [
      upperMeta,
      upperLock,
      join(data, "OTHER.SQLITE"),
      join(data, "OTHER.SQLITE-WAL"),
      join(data, "OTHER.SQLITE-SHM"),
      join(data, "OTHER.SQLITE-JOURNAL"),
      join(data, "ADMIN.TOKEN.00000000-0000-4000-8000-00000000000A.TMP"),
    ];
    for (const file of files) {
      if (file !== upperMeta && file !== upperLock) writeFileSync(file, "x");
      native.protect(file, wide);
    }
    const guard = privateFileGuard(native, {
      requireOwner: true,
      verifyOnly: true,
    });
    expect(() => guard.directory(data)).toThrow();
    for (const file of files) expect(() => guard.file(file)).toThrow();
    const failure = await invokeUp(data, "proj").then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ForgeFailure);
    const message = (failure as ForgeFailure).error.message;
    expect(message).not.toContain("not empty");
    expect(message).toContain("Restore your private copy of admin.token");
    guard.directory(data);
    for (const file of files) guard.file(file);
  }),
);

test.skipIf(process.platform !== "win32")(
  "serve up refuses a capital-letter hard-linked database on Windows without changing access",
  withWideRoot(async (root, data, native) => {
    mkdirSync(data);
    const wideDir = `D:P(A;OICI;FA;;;${native.sid})(A;OICI;0x1301bf;;;AU)`;
    native.protect(data, wideDir);
    const { metaPath } = seedRegistry(data);
    const upperMeta = join(data, "SERVE-META.SQLITE");
    renameSync(metaPath, upperMeta);
    const projectPath = join(data, "PROJ.SQLITE");
    const outsidePath = join(root, "outside-upper.sqlite");
    writeFileSync(projectPath, "p");
    linkSync(projectPath, outsidePath);
    const wide = `D:P(A;;FA;;;${native.sid})(A;;FR;;;AU)`;
    native.protect(upperMeta, wide);
    native.protect(projectPath, wide);
    const beforeData = native.read(data);
    const beforeMeta = native.read(upperMeta);
    const beforeProject = native.read(projectPath);
    const beforeOutside = native.read(outsidePath);
    const failure = await invokeUp(data, "proj").then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ForgeFailure);
    const message = (failure as ForgeFailure).error.message;
    expect(message).toContain(
      "The Serve home folder could not be made private.",
    );
    expect(message).not.toContain(data);
    expect(message).not.toContain(upperMeta);
    expect(message).not.toContain(projectPath);
    expect(message).not.toContain(outsidePath);
    expect(native.read(data)).toBe(beforeData);
    expect(native.read(upperMeta)).toBe(beforeMeta);
    expect(native.read(projectPath)).toBe(beforeProject);
    expect(native.read(outsidePath)).toBe(beforeOutside);
  }),
);

for (const name of ["proj.sqlite", "other.sqlite-wal", "admin.token"])
  test.skipIf(process.platform !== "win32")(
    `serve up refuses a wide ${name} planted while protecting the home folder without repairing or opening anything`,
    withWideRoot((root, data, native) => {
      mkdirSync(data);
      const wideDir = `D:P(A;OICI;FA;;;${native.sid})(A;OICI;0x1301bf;;;AU)`;
      native.protect(data, wideDir);
      const { metaPath } = seedRegistry(data);
      const planted = join(data, name);
      const beforeData = native.read(data);
      const wide = "D:P(A;;FA;;;S-1-5-21-1-1-1-1001)(A;;FR;;;AU)";
      const windowsAclPath = fileURLToPath(
        new URL("../../src/adapters/process/windows-acl.ts", import.meta.url),
      );
      const privateAclPath = fileURLToPath(
        new URL(
          "../../src/adapters/store-sqlite/private-acl.ts",
          import.meta.url,
        ),
      );
      const storePath = fileURLToPath(
        new URL("../../src/adapters/store-sqlite/index.ts", import.meta.url),
      );
      const commandsPath = new URL(
        "../../src/assembly/serve/commands.ts",
        import.meta.url,
      ).href;
      const manifestPath = new URL(
        "../../src/blocks/serve/forge.block.json",
        import.meta.url,
      ).href;
      const schemaPath = new URL(
        "../../src/blocks/serve/schemas/up-input.json",
        import.meta.url,
      ).href;
      const agentEnvPath = new URL("../support/agent-env.ts", import.meta.url)
        .href;
      const script = `
        import { mock } from "bun:test";
        import assert from "node:assert/strict";
        import { existsSync, writeFileSync } from "node:fs";
        import { join } from "node:path";
        const data = ${JSON.stringify(data)};
        const root = ${JSON.stringify(root)};
        const metaPath = ${JSON.stringify(metaPath)};
        const planted = ${JSON.stringify(planted)};
        const beforeData = ${JSON.stringify(beforeData)};
        const wide = ${JSON.stringify(wide)};
        let dirAcl = beforeData;
        const priv = "D:P(A;;FA;;;S-1-5-21-1-1-1-1001)";
        const acls = new Map([[metaPath, priv]]);
        const hardenPaths = [];
        let openCalls = 0;
        const protectedPaths = [];
        const fakeNative = {
          sid: "S-1-5-21-1-1-1-1001",
          owner: () => "S-1-5-21-1-1-1-1001",
          read: (path) => (path === data ? dirAcl : acls.get(path)),
          protect: (path, sddl) => {
            protectedPaths.push(path);
            if (path === data) {
              dirAcl = sddl;
              writeFileSync(planted, "x");
              acls.set(planted, wide);
            }
          },
        };
        const realStore = await import(${JSON.stringify(storePath)});
        mock.module(${JSON.stringify(windowsAclPath)}, () => ({
          windowsPrivateFiles: () => fakeNative,
        }));
        mock.module(${JSON.stringify(privateAclPath)}, () => ({
          hardenPrivatePaths: async (paths) => {
            hardenPaths.push(...paths);
            for (const path of paths) acls.set(path, priv);
          },
        }));
        mock.module(${JSON.stringify(storePath)}, () => ({
          ...realStore,
          acquireSqliteLock: async () => {
            openCalls += 1;
            throw new Error("unexpected lock open");
          },
          loadBinding: async () => {
            openCalls += 1;
            throw new Error("unexpected db open");
          },
        }));
        const { foreground } = await import(${JSON.stringify(commandsPath)});
        const { default: manifest } = await import(${JSON.stringify(manifestPath)}, { with: { type: "json" } });
        const { default: upInput } = await import(${JSON.stringify(schemaPath)}, { with: { type: "json" } });
        const { withoutAgentEnv } = await import(${JSON.stringify(agentEnvPath)});
        const target = {
          op: "serve.up",
          admitted: true,
          declaration: manifest.operations["serve.up"],
          docs: { title: "serve.up", summary: "Run serve.up" },
          inputSchema: upInput,
        };
        const request = {
          schemaVersion: "forge.invocation/1",
          requestId: "test-serve-up-relist-planted",
          op: "serve.up",
          input: { dataDir: data, project: "proj", port: 0 },
          caller: "human",
          context: {},
        };
        const paths = { root: "", stateRoot: "", manifestRoot: "", deviceRoot: "" };
        let failure;
        try {
          await withoutAgentEnv(() => foreground.get("serve.up")(request, target, paths));
        } catch (error) {
          failure = error;
        }
        assert.ok(failure?.error, "expected ForgeFailure");
        const message = failure.error.message;
        assert.equal(failure.error.code, "UNAVAILABLE");
        assert.match(message, /The Serve home folder could not be made private\\./);
        assert.equal(message.includes(data), false, message);
        assert.equal(message.includes(root), false, message);
        assert.deepEqual(protectedPaths, [data]);
        assert.equal(hardenPaths.includes(planted), false);
        assert.equal(acls.get(planted), wide);
        assert.equal(openCalls, 0);
        assert.equal(existsSync(join(data, "serve.lock.sqlite")), false);
      `;
      const result = spawnSync(process.execPath, ["--eval", script], {
        encoding: "utf8",
        timeout: 15000,
      });
      expect(result.status, result.stderr).toBe(0);
    }),
  );

test.skipIf(process.platform === "win32")(
  "serve up does not refuse mode 0644 databases inside a mode 0700 Unix home",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-serve-up-unix-mode-"));
    const data = join(root, "data");
    try {
      mkdirSync(data, { mode: 0o700 });
      chmodSync(data, 0o700);
      const { metaPath } = seedRegistry(data);
      const projectPath = join(data, "other.sqlite");
      const walPath = join(data, "other.sqlite-wal");
      writeFileSync(projectPath, "p");
      writeFileSync(walPath, "w");
      chmodSync(metaPath, 0o644);
      chmodSync(projectPath, 0o644);
      chmodSync(walPath, 0o644);
      const failure = await invokeUp(data, "proj").then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(ForgeFailure);
      const message = (failure as ForgeFailure).error.message;
      expect(message).toContain("Restore your private copy of admin.token");
      expect(message).not.toContain(
        "The Serve home folder could not be made private.",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

for (const stage of ["private", "wide", "hardening"] as const)
  test.skipIf(process.platform !== "win32")(
    `serve up continues when a side file vanishes during home protection (${stage})`,
    withWideRoot((_root, data, native) => {
      mkdirSync(data);
      const wideDir = `D:P(A;OICI;FA;;;${native.sid})(A;OICI;0x1301bf;;;AU)`;
      native.protect(data, wideDir);
      const { metaPath } = seedRegistry(data);
      const walPath = join(data, "other.sqlite-wal");
      writeFileSync(walPath, "w");
      const beforeData = native.read(data);
      const priv = "D:P(A;;FA;;;S-1-5-21-1-1-1-1001)";
      const wide = "D:P(A;;FA;;;S-1-5-21-1-1-1-1001)(A;;FR;;;AU)";
      const windowsAclPath = fileURLToPath(
        new URL("../../src/adapters/process/windows-acl.ts", import.meta.url),
      );
      const privateAclPath = fileURLToPath(
        new URL(
          "../../src/adapters/store-sqlite/private-acl.ts",
          import.meta.url,
        ),
      );
      const commandsPath = new URL(
        "../../src/assembly/serve/commands.ts",
        import.meta.url,
      ).href;
      const manifestPath = new URL(
        "../../src/blocks/serve/forge.block.json",
        import.meta.url,
      ).href;
      const schemaPath = new URL(
        "../../src/blocks/serve/schemas/up-input.json",
        import.meta.url,
      ).href;
      const agentEnvPath = new URL("../support/agent-env.ts", import.meta.url)
        .href;
      const script = `
        import { mock } from "bun:test";
        import assert from "node:assert/strict";
        import { unlinkSync } from "node:fs";
        const data = ${JSON.stringify(data)};
        const metaPath = ${JSON.stringify(metaPath)};
        const walPath = ${JSON.stringify(walPath)};
        const beforeData = ${JSON.stringify(beforeData)};
        const priv = ${JSON.stringify(priv)};
        const walAcl = ${JSON.stringify(stage === "private" ? priv : wide)};
        let dirAcl = beforeData;
        const acls = new Map([[metaPath, priv], [walPath, walAcl]]);
        const hardenPaths = [];
        const fakeNative = {
          sid: "S-1-5-21-1-1-1-1001",
          owner: () => "S-1-5-21-1-1-1-1001",
          read: (path) => (path === data ? dirAcl : acls.get(path)),
          protect: (path, sddl) => {
            if (path === data) {
              dirAcl = sddl;
              if (${stage === "hardening"}) return;
              unlinkSync(walPath);
              acls.delete(walPath);
            }
          },
        };
        mock.module(${JSON.stringify(windowsAclPath)}, () => ({
          windowsPrivateFiles: () => fakeNative,
        }));
        mock.module(${JSON.stringify(privateAclPath)}, () => ({
          hardenPrivatePaths: async (paths) => {
            hardenPaths.push(...paths);
            if (paths.includes(walPath)) {
              unlinkSync(walPath);
              throw new Error("sidecar vanished");
            }
            for (const path of paths) acls.set(path, priv);
          },
        }));
        const { foreground } = await import(${JSON.stringify(commandsPath)});
        const { default: manifest } = await import(${JSON.stringify(manifestPath)}, { with: { type: "json" } });
        const { default: upInput } = await import(${JSON.stringify(schemaPath)}, { with: { type: "json" } });
        const { withoutAgentEnv } = await import(${JSON.stringify(agentEnvPath)});
        const target = {
          op: "serve.up",
          admitted: true,
          declaration: manifest.operations["serve.up"],
          docs: { title: "serve.up", summary: "Run serve.up" },
          inputSchema: upInput,
        };
        const request = {
          schemaVersion: "forge.invocation/1",
          requestId: "test-serve-up-relist-vanished",
          op: "serve.up",
          input: { dataDir: data, project: "proj", port: 0 },
          caller: "human",
          context: {},
        };
        const paths = { root: "", stateRoot: "", manifestRoot: "", deviceRoot: "" };
        let failure;
        try {
          await withoutAgentEnv(() => foreground.get("serve.up")(request, target, paths));
        } catch (error) {
          failure = error;
        }
        assert.ok(failure?.error, "expected ForgeFailure");
        assert.match(failure.error.message, /Restore your private copy of admin\\.token/);
        assert.deepEqual(hardenPaths, ${stage === "hardening"} ? [walPath] : []);
      `;
      const result = spawnSync(process.execPath, ["--eval", script], {
        encoding: "utf8",
        timeout: 15000,
      });
      expect(result.status, result.stderr).toBe(0);
    }),
  );

test.skipIf(process.platform !== "win32")(
  "serve up starts an ordinary home as before",
  withWideRoot(async (_root, data, native) => {
    mkdirSync(data);
    const { token } = seedRegistry(data);
    const tokenPath = join(data, "admin.token");
    const projectPath = join(data, "other.sqlite");
    writeFileSync(tokenPath, token);
    writeFileSync(projectPath, "x");
    native.protect(data, `D:P(A;OICI;FA;;;${native.sid})`);
    native.protect(tokenPath, `D:P(A;;FA;;;${native.sid})`);
    native.protect(projectPath, `D:P(A;;FA;;;${native.sid})`);
    native.protect(
      join(data, "serve-meta.sqlite"),
      `D:P(A;;FA;;;${native.sid})`,
    );
    const blocker = createServer();
    blocker.listen({ host: "127.0.0.1", port: 0, exclusive: true });
    await once(blocker, "listening");
    try {
      const address = blocker.address();
      if (address === null || typeof address === "string")
        throw new Error("Expected TCP address");
      const failure = await invokeUp(data, "other", address.port).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(ForgeFailure);
      expect((failure as ForgeFailure).error.message).toContain(
        "Failed at start.",
      );
      const guard = privateFileGuard(native, {
        requireOwner: true,
        verifyOnly: true,
      });
      guard.directory(data);
      guard.file(tokenPath);
      guard.file(projectPath);
      guard.file(join(data, "serve-meta.sqlite"));
      guard.file(join(data, "serve.lock.sqlite"));
    } finally {
      await new Promise<void>((resolveClose, rejectClose) =>
        blocker.close((error) => (error ? rejectClose(error) : resolveClose())),
      );
    }
  }),
);

test.skipIf(process.platform !== "win32")(
  "real repair refuses a foreign replacement before granting access",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "home-"));
    const file = join(root, "index.sqlite-wal");
    const native = windowsPrivateFiles();
    let replaced = false;
    try {
      writeFileSync(file, "");
      let before = "";
      const open = secureServeUpHome(root, () => ({
        ...native,
        owner(path) {
          return replaced && path === file ? "other" : native.owner(path);
        },
        read(path) {
          if (path === file && !replaced) {
            queueMicrotask(() => {
              if (!replaced) {
                renameSync(file, join(root, "old"));
                writeFileSync(file, "");
                before = native.read(file);
                replaced = true;
              }
            });
            return "D:";
          }
          return native.read(path);
        },
      }));
      await expect(open).rejects.toThrow("index.sqlite-wal");
      expect(replaced).toBeTrue();
      expect(native.read(file)).toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  5000,
);
