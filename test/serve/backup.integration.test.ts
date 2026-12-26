import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpCandidate } from "../../src/contract/mcp.ts";
import type { SchemaObject } from "../../src/contract/schema.ts";
import type {
  InvocationRequest,
  OperationDeclaration,
  ResultEnvelope,
} from "../../src/generated/types.ts";
import manifest from "../../src/blocks/serve/forge.block.json" with { type: "json" };
import backupInput from "../../src/blocks/serve/schemas/backup-input.json" with { type: "json" };
import initInput from "../../src/blocks/serve/schemas/init-input.json" with { type: "json" };
import registerInput from "../../src/blocks/serve/schemas/register-input.json" with { type: "json" };
import mintInput from "../../src/blocks/serve/schemas/device-mint-input.json" with { type: "json" };
import revokeInput from "../../src/blocks/serve/schemas/device-revoke-input.json" with { type: "json" };
import restoreInput from "../../src/blocks/serve/schemas/restore-input.json" with { type: "json" };
import startInput from "../../src/blocks/serve/schemas/start-input.json" with { type: "json" };
import { freePort } from "./support.ts";

const { foreground } = (await import(
  new URL("../../dist/src/assembly/serve/commands.js", import.meta.url).href
)) as typeof import("../../src/assembly/serve/commands.ts");
const { acquireServeExclusiveLock } = (await import(
  new URL("../../dist/src/assembly/serve/backup.js", import.meta.url).href
)) as {
  acquireServeExclusiveLock: (dataDir: string) => Promise<{ release(): void }>;
};
const { ForgeFailure } = (await import(
  new URL("../../dist/src/contract/failure.js", import.meta.url).href
)) as typeof import("../../src/contract/failure.ts");

const schemas: Readonly<Record<string, unknown>> = {
  "serve.init": initInput,
  "serve.register": registerInput,
  "serve.device-mint": mintInput,
  "serve.device-revoke": revokeInput,
  "serve.backup": backupInput,
  "serve.restore": restoreInput,
  "serve.start": startInput,
};

const targetFor = (op: string): McpCandidate => {
  const declaration = manifest.operations[
    op as keyof typeof manifest.operations
  ] as unknown as OperationDeclaration;
  return {
    op,
    admitted: true,
    declaration,
    docs: { title: op, summary: `Run ${op}` },
    inputSchema: schemas[op] as SchemaObject,
  };
};

const invoke = async (
  op: string,
  input: Record<string, unknown>,
  options?: { signal?: AbortSignal },
): Promise<ResultEnvelope> => {
  const handler = foreground.get(op)!;
  const request: InvocationRequest = {
    schemaVersion: "forge.invocation/1",
    requestId: `test-${op}`,
    op,
    input,
    caller: "human",
    context: {},
  };
  const paths = { root: "", stateRoot: "", manifestRoot: "", deviceRoot: "" };
  return handler(request, targetFor(op), paths, options?.signal);
};

const codeOf = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
  } catch (error) {
    if (error instanceof ForgeFailure) return error.error.code;
    throw error;
  }
  throw new Error("expected a refusal");
};

const resultOf = (envelope: ResultEnvelope): Record<string, unknown> =>
  envelope.result as Record<string, unknown>;

const withTempDir = async (
  run: (root: string) => Promise<void>,
): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "forge-serve-backup-"));
  try {
    await run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

interface RunningServer {
  readonly url: string;
  stop(): Promise<void>;
}

const startServer = async (dataDir: string): Promise<RunningServer> => {
  const port = await freePort();
  const controller = new AbortController();
  const started = invoke(
    "serve.start",
    { dataDir, port },
    { signal: controller.signal },
  );
  const url = `http://127.0.0.1:${port}`;
  let healthy = false;
  for (let attempt = 0; attempt < 60 && !healthy; attempt += 1) {
    healthy = await fetch(`${url}/healthz`, {
      signal: AbortSignal.timeout(2_000),
    })
      .then((response) => response.status === 200)
      .catch(() => false);
    if (!healthy)
      await new Promise((resolveWait) => setTimeout(resolveWait, 250));
  }
  if (!healthy) throw new Error("serve.start did not answer health checks");
  return {
    url,
    stop: async (): Promise<void> => {
      controller.abort();
      await started;
    },
  };
};

const seeded = async (
  dataDir: string,
): Promise<{ adminToken: string; token: string }> => {
  const init = await invoke("serve.init", { dataDir });
  await invoke("serve.register", { dataDir, project: "proj" });
  const minted = await invoke("serve.device-mint", {
    dataDir,
    project: "proj",
    device: "laptop",
    session: "s1",
    ttlMs: 3_600_000,
  });
  return {
    adminToken: String(resultOf(init).adminToken),
    token: String(resultOf(minted).token),
  };
};

test("backup then restore into a fresh directory keeps the minted device token working", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    const { token } = await seeded(dataDir);
    const outDir = join(root, "backup");
    const backed = await invoke("serve.backup", { dataDir, out: outDir });
    expect(resultOf(backed).files).toEqual([
      "serve-meta.sqlite",
      "proj.sqlite",
    ]);
    const manifest = JSON.parse(
      readFileSync(join(outDir, "manifest.json"), "utf8"),
    ) as { files: { name: string; sha256: string; bytes: number }[] };
    expect(manifest.files.map((file) => file.name)).toEqual([
      "serve-meta.sqlite",
      "proj.sqlite",
    ]);
    if (process.platform !== "win32") {
      for (const name of ["serve-meta.sqlite", "proj.sqlite", "manifest.json"])
        expect(statSync(join(outDir, name)).mode & 0o777).toBe(0o600);
    }
    const restoredDir = join(root, "restored");
    const restored = await invoke("serve.restore", {
      from: outDir,
      dataDir: restoredDir,
    });
    expect(resultOf(restored).projects).toEqual(["proj"]);
    expect(readdirSync(restoredDir).sort()).toEqual([
      "proj.sqlite",
      "serve-meta.sqlite",
      "serve.lock.sqlite",
    ]);
    const syncEpochSaltOf = (path: string): string | undefined => {
      const db = new DatabaseSync(path);
      try {
        const row = db
          .prepare(
            "SELECT value FROM forge_serve_kv WHERE key='sync_epoch_salt'",
          )
          .get() as Record<string, unknown> | undefined;
        return typeof row?.value === "string" ? row.value : undefined;
      } finally {
        db.close();
      }
    };
    expect(syncEpochSaltOf(join(outDir, "proj.sqlite"))).toBeUndefined();
    expect(syncEpochSaltOf(join(restoredDir, "proj.sqlite"))).toMatch(/\S/);
    const server = await startServer(restoredDir);
    try {
      const created = await fetch(`${server.url}/p/proj/command`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          requestId: "backup-restore-create-1",
          op: "issue.create",
          input: { title: "After restore" },
          context: { actor: { kind: "agent", id: "agent-1" } },
        }),
        signal: AbortSignal.timeout(10_000),
      });
      expect(created.status).toBe(200);
      const body = (await created.json()) as { result: { title: string } };
      expect(body.result.title).toBe("After restore");
    } finally {
      await server.stop();
    }
  });
}, 30_000);

test("backup and restore keep who placed a hold and the restored hold can be released", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    const { adminToken } = await seeded(dataDir);
    const hold = async (url: string, action?: "hold" | "release") => {
      const response = await fetch(`${url}/p/proj/hold`, {
        method: action === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
          "x-forge-hold-device": "laptop",
        },
        ...(action === undefined ? {} : { body: JSON.stringify({ action }) }),
        signal: AbortSignal.timeout(10_000),
      });
      expect(response.status).toBe(200);
      return ((await response.json()) as { value: unknown }).value;
    };
    const source = await startServer(dataDir);
    let shown: unknown;
    try {
      await hold(source.url, "hold");
      shown = await hold(source.url);
      expect(shown).toMatchObject({
        state: "held",
        placement: { reportedDevice: "laptop" },
      });
    } finally {
      await source.stop();
    }
    const outDir = join(root, "backup");
    const restoredDir = join(root, "restored");
    await invoke("serve.backup", { dataDir, out: outDir });
    await invoke("serve.restore", { from: outDir, dataDir: restoredDir });
    const restored = await startServer(restoredDir);
    try {
      expect(await hold(restored.url)).toEqual(shown);
      expect(await hold(restored.url, "release")).toEqual({ held: false });
      expect(await hold(restored.url)).toEqual({ state: "free" });
    } finally {
      await restored.stop();
    }
  });
}, 30_000);

test("backup refuses while a server holds the data directory and succeeds after it stops", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    await seeded(dataDir);
    const outDir = join(root, "backup");
    const server = await startServer(dataDir);
    try {
      expect(
        await codeOf(() => invoke("serve.backup", { dataDir, out: outDir })),
      ).toBe("INPUT_CONFLICT");
      expect(existsSync(outDir)).toBeFalse();
    } finally {
      await server.stop();
    }
    const backed = await invoke("serve.backup", { dataDir, out: outDir });
    expect(resultOf(backed).outDir).toBe(outDir);
  });
}, 30_000);

test("restore refuses a non-empty destination, a tampered file and a traversal manifest entry", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    await seeded(dataDir);
    const outDir = join(root, "backup");
    await invoke("serve.backup", { dataDir, out: outDir });
    const occupied = join(root, "occupied");
    await invoke("serve.init", { dataDir: occupied });
    expect(
      await codeOf(() =>
        invoke("serve.restore", { from: outDir, dataDir: occupied }),
      ),
    ).toBe("INPUT_CONFLICT");
    const tampered = join(root, "tampered");
    await invoke("serve.backup", { dataDir, out: tampered });
    const tamperBytes = Buffer.from(
      readFileSync(join(tampered, "proj.sqlite")),
    );
    tamperBytes[40] = (tamperBytes[40] ?? 0) ^ 0xff;
    writeFileSync(join(tampered, "proj.sqlite"), tamperBytes);
    const tamperedDest = join(root, "tampered-restored");
    expect(
      await codeOf(() =>
        invoke("serve.restore", { from: tampered, dataDir: tamperedDest }),
      ),
    ).toBe("INPUT_INVALID");
    expect(readdirSync(tamperedDest)).toEqual(["serve.lock.sqlite"]);
    const traversal = join(root, "traversal");
    await invoke("serve.backup", { dataDir, out: traversal });
    writeFileSync(
      join(traversal, "manifest.json"),
      `${JSON.stringify({
        version: 1,
        createdAt: 1,
        files: [{ name: "../evil.sqlite", sha256: "0".repeat(64), bytes: 1 }],
      })}\n`,
    );
    expect(
      await codeOf(() =>
        invoke("serve.restore", {
          from: traversal,
          dataDir: join(root, "traversal-restored"),
        }),
      ),
    ).toBe("INPUT_INVALID");
    expect(existsSync(join(root, "evil.sqlite"))).toBeFalse();
  });
}, 30_000);

test("register, device-mint and device-revoke succeed while a server holds a shared lock", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    await seeded(dataDir);
    const server = await startServer(dataDir);
    try {
      const registered = await invoke("serve.register", {
        dataDir,
        project: "proj2",
      });
      expect(resultOf(registered).project).toBe("proj2");
      const minted = await invoke("serve.device-mint", {
        dataDir,
        project: "proj",
        device: "laptop",
        session: "s2",
        ttlMs: 3_600_000,
      });
      const revoked = await invoke("serve.device-revoke", {
        dataDir,
        project: "proj",
        id: resultOf(minted).id,
      });
      expect(resultOf(revoked).revoked).toBe(resultOf(minted).id);
    } finally {
      await server.stop();
    }
  });
}, 30_000);

test("device-mint and register refuse while a backup holds the exclusive lock and succeed after release", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    await seeded(dataDir);
    const lock = await acquireServeExclusiveLock(dataDir);
    try {
      expect(
        await codeOf(() =>
          invoke("serve.device-mint", {
            dataDir,
            project: "proj",
            device: "laptop",
            session: "s2",
            ttlMs: 3_600_000,
          }),
        ),
      ).toBe("INPUT_CONFLICT");
      expect(
        await codeOf(() =>
          invoke("serve.register", { dataDir, project: "proj2" }),
        ),
      ).toBe("INPUT_CONFLICT");
    } finally {
      lock.release();
    }
    const minted = await invoke("serve.device-mint", {
      dataDir,
      project: "proj",
      device: "laptop",
      session: "s2",
      ttlMs: 3_600_000,
    });
    expect(typeof minted.ok).toBe("boolean");
  });
}, 30_000);

test("a second backup refuses while a first backup holds the exclusive lock", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    await seeded(dataDir);
    const outDir = join(root, "backup");
    const lock = await acquireServeExclusiveLock(dataDir);
    try {
      expect(
        await codeOf(() => invoke("serve.backup", { dataDir, out: outDir })),
      ).toBe("INPUT_CONFLICT");
      expect(existsSync(outDir)).toBeFalse();
    } finally {
      lock.release();
    }
    const backed = await invoke("serve.backup", { dataDir, out: outDir });
    expect(resultOf(backed).outDir).toBe(outDir);
  });
}, 30_000);

test("init refuses while a restore holds the exclusive lock and creates no registry file", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    mkdirSync(dataDir, { recursive: true });
    const lock = await acquireServeExclusiveLock(dataDir);
    try {
      expect(await codeOf(() => invoke("serve.init", { dataDir }))).toBe(
        "INPUT_CONFLICT",
      );
      expect(existsSync(join(dataDir, "serve-meta.sqlite"))).toBeFalse();
    } finally {
      lock.release();
    }
    const init = await invoke("serve.init", { dataDir });
    expect(typeof resultOf(init).adminToken).toBe("string");
  });
}, 30_000);

test("a holder killed with SIGKILL releases the serve lock for the next backup", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    await seeded(dataDir);
    const backupUrl = new URL(
      "../../dist/src/assembly/serve/backup.js",
      import.meta.url,
    ).href;
    const script = `import(${JSON.stringify(backupUrl)}).then(async (m) => { await m.acquireServeSharedLock(${JSON.stringify(dataDir)}); process.stdout.write("ready\\n"); setInterval(() => {}, 60000); }).catch((error) => { console.error(error); process.exit(1); })`;
    const child = spawn(process.execPath, ["-e", script]);
    try {
      await new Promise<void>((resolveReady, rejectReady) => {
        child.stdout.on("data", (chunk: Buffer) => {
          if (String(chunk).includes("ready")) resolveReady();
        });
        child.once("error", rejectReady);
        child.once("exit", (code) =>
          rejectReady(new Error(`lock holder exited early with ${code}`)),
        );
      });
      const outDir = join(root, "backup");
      expect(
        await codeOf(() => invoke("serve.backup", { dataDir, out: outDir })),
      ).toBe("INPUT_CONFLICT");
      child.kill("SIGKILL");
      await new Promise<void>((resolveExit) => {
        child.once("exit", () => resolveExit());
      });
      const backed = await invoke("serve.backup", { dataDir, out: outDir });
      expect(resultOf(backed).outDir).toBe(outDir);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  });
}, 30_000);

test("restore rechecks destination contents after acquiring the lock and allows a pre-existing lock file", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    await seeded(dataDir);
    const outDir = join(root, "backup");
    await invoke("serve.backup", { dataDir, out: outDir });
    const restoredDir = join(root, "restored");
    mkdirSync(restoredDir, { recursive: true });
    writeFileSync(join(restoredDir, "serve-meta.sqlite"), "sentinel");
    expect(
      await codeOf(() =>
        invoke("serve.restore", { from: outDir, dataDir: restoredDir }),
      ),
    ).toBe("INPUT_CONFLICT");
    expect(readFileSync(join(restoredDir, "serve-meta.sqlite"), "utf8")).toBe(
      "sentinel",
    );
    rmSync(join(restoredDir, "serve-meta.sqlite"), { force: true });
    const restored = await invoke("serve.restore", {
      from: outDir,
      dataDir: restoredDir,
    });
    expect(resultOf(restored).projects).toEqual(["proj"]);
    expect(readdirSync(restoredDir).sort()).toEqual([
      "proj.sqlite",
      "serve-meta.sqlite",
      "serve.lock.sqlite",
    ]);
  });
}, 30_000);

test("backup into a pre-existing empty output directory succeeds", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    await seeded(dataDir);
    const outDir = join(root, "backup");
    mkdirSync(outDir, { recursive: true });
    const backed = await invoke("serve.backup", { dataDir, out: outDir });
    expect(resultOf(backed).files).toEqual([
      "serve-meta.sqlite",
      "proj.sqlite",
    ]);
    expect(readdirSync(outDir).sort()).toEqual([
      "manifest.json",
      "proj.sqlite",
      "serve-meta.sqlite",
    ]);
  });
}, 30_000);

const registryFile = "serve-meta.sqlite";
const readerQuery =
  "SELECT value FROM serve_meta WHERE key='min_reader_version'";

function setReader(dir: string, value: string): void {
  const db = new DatabaseSync(join(dir, registryFile));
  try {
    db.prepare(
      "INSERT INTO serve_meta (key, value) VALUES ('min_reader_version', ?)",
    ).run(value);
  } finally {
    db.close();
  }
}

function directoryHashes(dir: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(dir).map((name) => {
      const bytes = readFileSync(join(dir, name));
      return [name, createHash("sha256").update(bytes).digest("hex")];
    }),
  );
}

test("a registry without a minimum reader opens without changing its files", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    await invoke("serve.init", { dataDir });
    const before = directoryHashes(dataDir);
    await invoke("serve.backup", { dataDir, out: join(root, "backup") });
    expect(directoryHashes(dataDir)).toEqual(before);
    const db = new DatabaseSync(join(dataDir, registryFile));
    try {
      expect(db.prepare(readerQuery).get()).toBeUndefined();
    } finally {
      db.close();
    }
  });
}, 30_000);

test("a supported reader opens and backup and restore preserve its exact value", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    const out = join(root, "backup");
    const restored = join(root, "restored");
    await invoke("serve.init", { dataDir });
    setReader(dataDir, "2");
    await invoke("serve.register", { dataDir, project: "proj" });
    await invoke("serve.backup", { dataDir, out });
    await invoke("serve.restore", { dataDir: restored, from: out });
    for (const dir of [dataDir, out, restored]) {
      const db = new DatabaseSync(join(dir, registryFile));
      try {
        expect(db.prepare(readerQuery).get()?.value).toBe("2");
      } finally {
        db.close();
      }
    }
  });
}, 30_000);

function registryContents(dir: string) {
  const db = new DatabaseSync(join(dir, registryFile));
  try {
    return {
      schema: db.prepare("SELECT * FROM sqlite_schema ORDER BY name").all(),
      meta: db.prepare("SELECT * FROM serve_meta ORDER BY key").all(),
      projects: db.prepare("SELECT * FROM serve_projects").all(),
      seals: db.prepare("SELECT * FROM serve_seals").all(),
    };
  } finally {
    db.close();
  }
}

test("a newer reader is refused before switching DELETE journaling to WAL", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    await invoke("serve.init", { dataDir });
    setReader(dataDir, "3");
    const path = join(dataDir, registryFile);
    const db = new DatabaseSync(path);
    db.exec("PRAGMA journal_mode=DELETE");
    db.close();
    await expect(invoke("serve.init", { dataDir })).rejects.toThrow(
      "newer Forge",
    );
    const reopened = new DatabaseSync(path);
    try {
      const mode = reopened.prepare("PRAGMA journal_mode").get();
      expect(mode?.journal_mode).toBe("delete");
    } finally {
      reopened.close();
    }
  });
}, 30_000);

test("every Serve entry point refuses a newer reader without changing rows or schema", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    const out = join(root, "backup");
    const restored = join(root, "restored");
    await invoke("serve.init", { dataDir });
    setReader(dataDir, "3");
    const bytes = readFileSync(join(dataDir, registryFile));
    const before = directoryHashes(dataDir);
    const files = [
      { name: registryFile, bytes: bytes.length, sha256: before[registryFile] },
    ];
    writeFileSync(
      join(dataDir, "manifest.json"),
      JSON.stringify({ version: 1, createdAt: 1, files }),
    );
    const snapshot = registryContents(dataDir);
    const project = "proj";
    const cases = {
      "serve.init": { dataDir },
      "serve.register": { dataDir, project },
      "serve.start": { dataDir, port: 0 },
      "serve.device-mint": {
        dataDir,
        project,
        device: "laptop",
        session: "s1",
        ttlMs: 60_000,
      },
      "serve.device-revoke": { dataDir, project, id: "example" },
      "serve.backup": { dataDir, out },
      "serve.restore": { dataDir: restored, from: dataDir },
    };
    expect(Object.keys(cases).sort()).toEqual([...foreground.keys()].sort());
    for (const [op, input] of Object.entries(cases)) {
      await expect(
        invoke(op, input, { signal: AbortSignal.abort() }),
      ).rejects.toThrow("newer Forge");
      expect(registryContents(dataDir)).toEqual(snapshot);
      expect(existsSync(out)).toBeFalse();
      if (existsSync(restored))
        expect(readdirSync(restored)).toEqual(["serve.lock.sqlite"]);
    }
  });
}, 30_000);

test("a minimum reader committed only in the WAL is seen with the writer open", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    await invoke("serve.init", { dataDir });
    const path = join(dataDir, registryFile);
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA wal_autocheckpoint=0");
      db.exec("INSERT INTO serve_meta VALUES ('min_reader_version', '3')");
      const wal = readFileSync(path + "-wal");
      expect(wal.length).toBeGreaterThan(0);
      await expect(invoke("serve.init", { dataDir })).rejects.toThrow(
        "newer Forge",
      );
      expect(db.prepare(readerQuery).get()?.value).toBe("3");
    } finally {
      db.close();
    }
  });
}, 30_000);
