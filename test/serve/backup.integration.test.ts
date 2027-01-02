import { createHash } from "node:crypto";
import { PROJECT_ID } from "../assembly/cloud-fixture.ts";
import { spawnCapture } from "../spawn-capture.ts";
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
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
import requestsInput from "../../src/blocks/serve/schemas/device-requests-input.json" with { type: "json" };
import approveInput from "../../src/blocks/serve/schemas/device-approve-input.json" with { type: "json" };
import denyInput from "../../src/blocks/serve/schemas/device-deny-input.json" with { type: "json" };
import restoreInput from "../../src/blocks/serve/schemas/restore-input.json" with { type: "json" };
import upInput from "../../src/blocks/serve/schemas/up-input.json" with { type: "json" };
import startInput from "../../src/blocks/serve/schemas/start-input.json" with { type: "json" };
import { withoutAgentEnv } from "../support/agent-env.ts";
import { freePort } from "./support.ts";

const { foreground } = (await import(
  new URL("../../dist/src/assembly/serve/commands.js", import.meta.url).href
)) as typeof import("../../src/assembly/serve/commands.ts");
const { acquireServeExclusiveLock, acquireServeUpLock } = (await import(
  new URL("../../dist/src/assembly/serve/backup.js", import.meta.url).href
)) as {
  acquireServeUpLock: (dataDir: string) => Promise<{ release(): void }>;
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
  "serve.device-list": requestsInput,
  "serve.device-requests": requestsInput,
  "serve.device-approve": approveInput,
  "serve.device-deny": denyInput,
  "serve.backup": backupInput,
  "serve.restore": restoreInput,
  "serve.up": upInput,
  "serve.start": startInput,
  "serve.status": initInput,
  "serve.stop": initInput,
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
  const run = () => handler(request, targetFor(op), paths, options?.signal);
  return op === "serve.up" ||
    op === "serve.device-approve" ||
    op === "serve.device-deny"
    ? withoutAgentEnv(run)
    : run();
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

const startServer = async (
  dataDir: string,
  op = "serve.start",
): Promise<RunningServer> => {
  const port = await freePort();
  const controller = new AbortController();
  const started = invoke(
    op,
    { dataDir, port, ...(op === "serve.up" ? { project: "proj" } : {}) },
    { signal: controller.signal },
  );
  const url = `http://127.0.0.1:${port}`;
  let healthy = false;
  for (let attempt = 0; attempt < 60 && !healthy; attempt += 1) {
    healthy = await fetch(`${url}/healthz`, {
      signal: AbortSignal.timeout(2_000),
    })
      .then(
        (response) =>
          response.status === 200 &&
          (
            JSON.parse(readFileSync(join(dataDir, "serve.log"), "utf8")) as {
              address: string;
            }
          ).address === url,
      )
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

test.skipIf(process.platform !== "win32")(
  "serve.up checks the startup lock before inspecting a busy sidecar",
  async () => {
    await withTempDir(async (root) => {
      const dataDir = join(root, "data");
      await seeded(dataDir);
      const lock = await acquireServeUpLock(dataDir);
      const sidecar = join(dataDir, "busy.sqlite-wal");
      mkdirSync(sidecar);
      const up = () =>
        invoke(
          "serve.up",
          { dataDir, project: "proj", port: 0 },
          { signal: AbortSignal.abort() },
        );
      try {
        await expect(up()).rejects.toThrow("already starting or running");
      } finally {
        lock.release();
      }
      await expect(up()).rejects.toThrow("could not be made private");
    });
  },
  30000,
);

for (const [first, second] of [
  ["serve.start", "serve.start"],
  ["serve.up", "serve.start"],
  ["serve.start", "serve.up"],
] as const)
  test(`${first} blocks ${second} until shutdown`, async () => {
    await withTempDir(async (root) => {
      const dataDir = join(root, "data");
      if (first === "serve.start") await seeded(dataDir);
      const server = await startServer(dataDir, first);
      try {
        const input = second === "serve.up" ? { project: "proj" } : {};
        await expect(
          invoke(
            second,
            { dataDir, port: 0, ...input },
            { signal: AbortSignal.abort() },
          ),
        ).rejects.toThrow("already starting or running");
      } finally {
        await server.stop();
      }
      await (await startServer(dataDir)).stop();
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

test("register, device-mint and device-revoke succeed while a server holds a reserved lock", async () => {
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

test("a registry without a minimum reader opens without changing persistent data", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    await invoke("serve.init", { dataDir });
    const persistentFiles = () => {
      const files = directoryHashes(dataDir);
      delete files[`${registryFile}-shm`];
      return files;
    };
    const before = persistentFiles();
    await invoke("serve.backup", { dataDir, out: join(root, "backup") });
    expect(persistentFiles()).toEqual(before);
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

test("a newer store refuses registry operations but allows status and stop without changes", async () => {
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
      "serve.up": { dataDir, project, port: 0 },
      "serve.start": { dataDir, port: 0 },
      "serve.device-mint": {
        dataDir,
        project,
        device: "laptop",
        session: "s1",
        ttlMs: 60_000,
      },
      "serve.device-revoke": { dataDir, project, id: "example" },
      "serve.device-list": { dataDir, project },
      "serve.device-requests": { dataDir, project },
      "serve.device-approve": {
        dataDir,
        project,
        id: "example",
        fingerprint: "example",
      },
      "serve.device-deny": { dataDir, project, id: "example" },
      "serve.backup": { dataDir, out },
      "serve.restore": { dataDir: restored, from: dataDir },
    };
    const controls = ["serve.status", "serve.stop"];
    expect([...Object.keys(cases), ...controls].sort()).toEqual(
      [...foreground.keys()].sort(),
    );
    const entries = readdirSync(dataDir).sort();
    for (const op of controls) {
      expect(await invoke(op, { dataDir })).toMatchObject({
        ok: true,
        result: { running: false },
      });
      expect(readdirSync(dataDir).sort()).toEqual(entries);
      expect(registryContents(dataDir)).toEqual(snapshot);
    }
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

const retryMessage =
  "Restore is incomplete. Restore again into a clean, empty directory.";
const consequences =
  "Changes made after the backup are lost. Issue, comment, note and decision numbers used since then may be given to different work, so older references can point to the wrong item. Refresh clients. Check writes sent just before the restore before sending them again.";

const backupBytes = (dir: string) =>
  readdirSync(dir)
    .sort()
    .map((name) => [name, readFileSync(join(dir, name))]);

async function restoreCli(root: string, args: string[], preload?: string) {
  mkdirSync(join(root, ".forge"));
  writeFileSync(
    join(root, ".forge", "config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: { serve: { source: { builtin: "forge/serve" } } },
    }),
  );
  writeFileSync(
    join(root, ".forge", "project.json"),
    `${JSON.stringify({ schema: 1, id: PROJECT_ID })}\n`,
  );
  const home = mkdtempSync(join(root, "cli-"));
  const folder = (name: string) => mkdtempSync(join(home, name));
  return spawnCapture(
    "node",
    [
      ...(preload
        ? ["--import", "data:text/javascript," + encodeURIComponent(preload)]
        : []),
      join(import.meta.dirname, "../../dist/bin/forge.js"),
      "serve",
      "restore",
      ...args,
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        HOME: folder("home"),
        USERPROFILE: folder("profile"),
        FORGE_HOME: folder("forge"),
        FORGE_DEVICE_ROOT: folder("device"),
        XDG_CONFIG_HOME: folder("config"),
        FORGE_DAEMON: "0",
      },
      timeout: 15000,
    },
  );
}

for (const count of [1, 2, 3]) {
  test(`restore interrupted after move ${count} blocks startup and administration until a fresh restore`, async () => {
    await withTempDir(async (root) => {
      const source = join(root, "source");
      await seeded(source);
      await invoke("serve.register", { dataDir: source, project: "second" });
      await invoke("serve.device-mint", {
        dataDir: source,
        project: "second",
        device: "laptop",
        session: "s2",
        ttlMs: 3600000,
      });
      const from = join(root, "backup");
      await invoke("serve.backup", { dataDir: source, out: from });
      const original = backupBytes(from);
      const dataDir = join(root, "partial");
      const interrupted = await restoreCli(
        root,
        ["--from", from, "--data-dir", dataDir],
        `
import fs from "node:fs";
import {syncBuiltinESMExports} from "node:module";
import {DatabaseSync} from "node:sqlite";
const prepare=DatabaseSync.prototype.prepare;
let checks=0;
DatabaseSync.prototype.prepare=function(sql,...args){
  if (sql === "PRAGMA integrity_check") checks++;
  return prepare.call(this,sql,...args);
};
const rename=fs.renameSync;
let moves=0;
fs.renameSync=(from,to)=>{
  const publishing = String(from).includes(".serve-restore-");
  if (publishing && checks !== 3) throw Error("unchecked project");
  rename(from, to);
  if (publishing && ++moves === ${count}) {
    fs.writeSync(1, "interrupted");
    process.kill(process.pid, "SIGKILL");
  }
};
syncBuiltinESMExports();
`,
      );
      expect(interrupted.stdout).toBe("interrupted");
      const published = readdirSync(dataDir).filter(
        (name) => name.endsWith(".sqlite") && name !== "serve.lock.sqlite",
      );
      expect(published).toHaveLength(count);
      const commands: [string, Record<string, unknown>][] = [
        ["serve.start", {}],
        ["serve.init", {}],
        ["serve.register", { project: "third" }],
        [
          "serve.device-mint",
          { project: "proj", device: "laptop", session: "s3", ttlMs: 3600000 },
        ],
        ["serve.device-revoke", { project: "proj", id: "one" }],
        ["serve.device-list", { project: "proj" }],
        ["serve.device-requests", { project: "proj" }],
        [
          "serve.device-approve",
          { project: "proj", id: "one", fingerprint: "one" },
        ],
        ["serve.device-deny", { project: "proj", id: "one" }],
        ["serve.backup", { out: join(root, "other") }],
        ["serve.restore", { from }],
      ];
      for (const [op, args] of commands) {
        await expect(
          invoke(op, { dataDir, ...args }, { signal: AbortSignal.abort() }),
        ).rejects.toThrow(retryMessage);
      }
      expect(published.includes("serve-meta.sqlite")).toBe(count === 3);
      expect(existsSync(join(dataDir, "serve-meta.sqlite"))).toBe(count === 3);
      const fresh = join(root, "fresh");
      await invoke("serve.restore", { from, dataDir: fresh });
      const server = await startServer(fresh);
      await server.stop();
      expect(backupBytes(from)).toEqual(original);
    });
  }, 30000);
}

for (const mode of ["--text", "--json"]) {
  test(`restore explains the backup time and consequences in ${mode}`, async () => {
    await withTempDir(async (root) => {
      const dataDir = join(root, "source");
      await seeded(dataDir);
      await invoke("serve.register", { dataDir, project: "unused" });
      const from = join(root, "backup");
      await invoke("serve.backup", { dataDir, out: from });
      const original = backupBytes(from);
      const { createdAt } = JSON.parse(
        readFileSync(join(from, "manifest.json"), "utf8"),
      ) as { createdAt: number };
      const fresh = join(root, "fresh");
      const result = await restoreCli(root, [
        "--from",
        from,
        "--data-dir",
        fresh,
        mode,
      ]);
      expect(result.status).toBe(0);
      expect(backupBytes(from)).toEqual(original);
      expect(readdirSync(fresh).sort()).toEqual([
        "proj.sqlite",
        "serve-meta.sqlite",
        "serve.lock.sqlite",
      ]);
      const message = `Restored the backup from ${new Date(createdAt).toISOString()}. ${consequences}`;
      if (mode === "--json")
        expect(
          (JSON.parse(result.stdout) as ResultEnvelope).warnings,
        ).toContainEqual({ code: "RESTORE_ROLLBACK", message });
      else expect(result.stdout).toContain(message);
    });
  }, 30000);
}

test("serve restore help and guide explain rollback and recovery", async () => {
  await withTempDir(async (root) => {
    const help = await restoreCli(root, ["--help"]);
    expect(help.status).toBe(0);
    for (const text of [
      help.stdout,
      readFileSync(join(import.meta.dirname, "../../docs/serve.md"), "utf8"),
    ]) {
      const normalized = text.replace(/\s+/g, " ");
      expect(normalized).toContain(consequences);
      expect(normalized).toContain("clean, empty directory");
      expect(normalized).toContain("backup time");
    }
  });
}, 30000);

test("restore rejects an invalid backup time before publishing any database", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "source");
    await seeded(dataDir);
    const from = join(root, "backup");
    await invoke("serve.backup", { dataDir, out: from });
    const path = join(from, "manifest.json");
    const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<
      string,
      unknown
    >;
    writeFileSync(path, JSON.stringify({ ...manifest, createdAt: 9e15 }));
    const fresh = join(root, "fresh");
    expect(
      await codeOf(() => invoke("serve.restore", { from, dataDir: fresh })),
    ).toBe("INPUT_INVALID");
    expect(existsSync(join(fresh, "serve-meta.sqlite"))).toBeFalse();
    expect(existsSync(join(fresh, "proj.sqlite"))).toBeFalse();
  });
}, 30000);

test("restore leaves the backup untouched when a parent alias points into it", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "source");
    await seeded(dataDir);
    const from = join(root, "backup");
    await invoke("serve.backup", { dataDir, out: from });
    const original = backupBytes(from);
    const alias = join(root, "alias");
    symlinkSync(from, alias, "junction");
    expect(
      await codeOf(() =>
        invoke("serve.restore", { from, dataDir: join(alias, "new", "data") }),
      ),
    ).toBe("INPUT_INVALID");
    expect(backupBytes(from)).toEqual(original);
  });
}, 30_000);

for (const kind of ["fresh", "old", "removed", "link"]) {
  if (kind === "link" && process.platform === "win32") continue;
  test(`Home operations handle a legacy waiting file (${kind})`, async () => {
    await withTempDir(async (root) => {
      const dataDir = join(root, "data");
      await (await startServer(dataDir, "serve.up")).stop();
      const marker = join(dataDir, "serve-meta.sqlite.waiting");
      const target = join(root, "sentinel");
      writeFileSync(target, "unchanged");
      if (kind === "link") symlinkSync(target, marker);
      else writeFileSync(marker, "unchanged", { mode: 0o600 });
      if (kind === "old") utimesSync(marker, 1, 1);
      for (const op of ["serve.up", "serve.start"]) {
        const server = await startServer(dataDir, op);
        try {
          if (kind === "removed" && op === "serve.up") rmSync(marker);
          await invoke("serve.status", { dataDir });
        } finally {
          await server.stop();
        }
      }
      const out = join(root, "backup");
      await invoke("serve.backup", { dataDir, out });
      const restored = join(root, "restored");
      await invoke("serve.restore", { from: out, dataDir: restored });
      for (const dir of [out, restored])
        expect(readdirSync(dir).some((name) => name.endsWith(".waiting"))).toBe(
          false,
        );
      expect(readFileSync(target, "utf8")).toBe("unchanged");
      if (kind !== "removed")
        expect(readFileSync(marker, "utf8")).toBe("unchanged");
    });
  }, 30_000);
}

const failureOf = async (
  run: () => Promise<unknown>,
): Promise<{ code: string; message: string }> => {
  try {
    await run();
  } catch (error) {
    if (error instanceof ForgeFailure) return error.error;
    throw error;
  }
  throw new Error("expected a refusal");
};

const linkFileOrSkip = (target: string, link: string): boolean => {
  try {
    symlinkSync(
      target,
      link,
      process.platform === "win32" ? "file" : undefined,
    );
    return true;
  } catch (error) {
    if (
      process.platform === "win32" &&
      ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")
    )
      return false;
    throw error;
  }
};

test("restore refuses an oversized manifest and keeps valid restore working", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "source");
    await seeded(dataDir);
    const from = join(root, "backup");
    await invoke("serve.backup", { dataDir, out: from });
    const manifestPath = join(from, "manifest.json");
    const originalManifest = readFileSync(manifestPath, "utf8");
    const padded = `${originalManifest.trimEnd()}${" ".repeat(1024 * 1024 + 1 - Buffer.byteLength(originalManifest.trimEnd()))}`;
    const oversized = join(root, "oversized-manifest");
    await invoke("serve.backup", { dataDir, out: oversized });
    writeFileSync(join(oversized, "manifest.json"), padded);
    const dest = join(root, "oversized-dest");
    const error = await failureOf(() =>
      invoke("serve.restore", { from: oversized, dataDir: dest }),
    );
    expect(error).toMatchObject({
      code: "INPUT_INVALID",
      message: "Backup manifest exceeds 1 MiB",
    });
    expect(error.message).not.toContain(root);
    expect(existsSync(dest)).toBeFalse();
    const valid = join(root, "valid-dest");
    const restored = await invoke("serve.restore", { from, dataDir: valid });
    expect(resultOf(restored).projects).toEqual(["proj"]);
    expect(readdirSync(valid).sort()).toEqual([
      "proj.sqlite",
      "serve-meta.sqlite",
      "serve.lock.sqlite",
    ]);
  });
}, 30_000);

test("restore refuses an oversized data file before opening it for copy", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "source");
    await seeded(dataDir);
    const from = join(root, "backup");
    await invoke("serve.backup", { dataDir, out: from });
    const projPath = join(from, "proj.sqlite");
    writeFileSync(
      projPath,
      Buffer.concat([readFileSync(projPath), Buffer.alloc(4096)]),
    );
    const dest = join(root, "oversized-data-dest");
    const result = await restoreCli(
      root,
      ["--from", from, "--data-dir", dest, "--json"],
      `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
for (const name of ["openSync", "readFileSync"]) {
  const original = fs[name];
  fs[name] = (path, ...args) => {
    if (String(path).endsWith("proj.sqlite")) {
      fs.writeSync(2, "unexpected-" + name);
      throw new Error("unexpected-" + name);
    }
    return original(path, ...args);
  };
}
syncBuiltinESMExports();
`,
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).not.toContain("unexpected-openSync");
    expect(result.stderr).not.toContain("unexpected-readFileSync");
    const output = result.stdout + result.stderr;
    expect(output).toContain("INPUT_INVALID");
    expect(output).toContain(
      "Backup file size does not match manifest: proj.sqlite",
    );
    expect(output).not.toContain(root);
    expect(readdirSync(dest)).toEqual(["serve.lock.sqlite"]);
  });
}, 30_000);

test("restore refuses a linked manifest and a linked data file", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "source");
    await seeded(dataDir);
    const linkedManifest = join(root, "linked-manifest");
    await invoke("serve.backup", { dataDir, out: linkedManifest });
    const outsideManifest = join(root, "outside-manifest.json");
    renameSync(join(linkedManifest, "manifest.json"), outsideManifest);
    if (!linkFileOrSkip(outsideManifest, join(linkedManifest, "manifest.json")))
      return;
    const manifestDest = join(root, "manifest-dest");
    const manifestError = await failureOf(() =>
      invoke("serve.restore", { from: linkedManifest, dataDir: manifestDest }),
    );
    expect(manifestError).toMatchObject({
      code: "INPUT_INVALID",
      message: "Backup manifest is not a regular file",
    });
    expect(manifestError.message).not.toContain(root);
    expect(existsSync(manifestDest)).toBeFalse();
    const linkedData = join(root, "linked-data");
    await invoke("serve.backup", { dataDir, out: linkedData });
    const outsideData = join(root, "outside-proj.sqlite");
    renameSync(join(linkedData, "proj.sqlite"), outsideData);
    if (!linkFileOrSkip(outsideData, join(linkedData, "proj.sqlite"))) return;
    const dataDest = join(root, "data-dest");
    const dataError = await failureOf(() =>
      invoke("serve.restore", { from: linkedData, dataDir: dataDest }),
    );
    expect(dataError).toMatchObject({
      code: "INPUT_INVALID",
      message: "Backup file is not a regular file: proj.sqlite",
    });
    expect(dataError.message).not.toContain(root);
    expect(readdirSync(dataDest)).toEqual(["serve.lock.sqlite"]);
  });
}, 30_000);

test("restore accepts a hard-linked manifest and data files in another folder", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "source");
    await seeded(dataDir);
    const from = join(root, "backup");
    await invoke("serve.backup", { dataDir, out: from });
    const snapshot = join(root, "snapshot");
    mkdirSync(snapshot, { recursive: true });
    for (const name of ["manifest.json", "proj.sqlite", "serve-meta.sqlite"])
      linkSync(join(from, name), join(snapshot, name));
    expect(statSync(join(snapshot, "manifest.json")).nlink).toBeGreaterThan(1);
    expect(statSync(join(snapshot, "proj.sqlite")).nlink).toBeGreaterThan(1);
    const dest = join(root, "restored");
    const restored = await invoke("serve.restore", {
      from: snapshot,
      dataDir: dest,
    });
    expect(resultOf(restored).projects).toEqual(["proj"]);
    expect(readdirSync(dest).sort()).toEqual([
      "proj.sqlite",
      "serve-meta.sqlite",
      "serve.lock.sqlite",
    ]);
  });
}, 30_000);

for (const [call, name, message] of [
  ["lstatSync", "manifest.json", "Backup manifest cannot be read"],
  ["openSync", "manifest.json", "Backup manifest cannot be read"],
  ["lstatSync", "proj.sqlite", "Backup file cannot be read: proj.sqlite"],
  ["openSync", "proj.sqlite", "Backup file cannot be read: proj.sqlite"],
] as const)
  test(`restore hides the folder path when ${call} is denied on ${name}`, async () => {
    await withTempDir(async (root) => {
      const dataDir = join(root, "source");
      await seeded(dataDir);
      const from = join(root, "backup");
      await invoke("serve.backup", { dataDir, out: from });
      const dest = join(root, "dest");
      const result = await restoreCli(
        root,
        ["--from", from, "--data-dir", dest, "--json"],
        `
import fs from "node:fs";
import { basename, dirname } from "node:path";
import { syncBuiltinESMExports } from "node:module";
const original = fs.${call};
fs.${call} = (path, ...args) => {
  const text = String(path);
  if (basename(text) === "${name}" && basename(dirname(text)) === "backup")
    throw Object.assign(
      new Error("EACCES: permission denied, ${call} '" + text + "'"),
      { code: "EACCES", path: text },
    );
  return original(path, ...args);
};
syncBuiltinESMExports();
`,
      );
      expect(result.status).not.toBe(0);
      const output = result.stdout + result.stderr;
      expect(output).toContain("INPUT_INVALID");
      expect(output).toContain(message);
      expect(output).not.toContain("EACCES");
      expect(output).not.toContain(root);
      expect(output).not.toContain(JSON.stringify(root).slice(1, -1));
    });
  }, 30_000);
