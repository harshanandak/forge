import { expect, test } from "bun:test";
import {
  existsSync,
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
import restoreInput from "../../src/blocks/serve/schemas/restore-input.json" with { type: "json" };
import startInput from "../../src/blocks/serve/schemas/start-input.json" with { type: "json" };
import { freePort } from "./support.ts";

const { foreground } = (await import(
  new URL("../../dist/src/assembly/serve/commands.js", import.meta.url).href
)) as typeof import("../../src/assembly/serve/commands.ts");
const { ForgeFailure } = (await import(
  new URL("../../dist/src/contract/failure.js", import.meta.url).href
)) as typeof import("../../src/contract/failure.ts");

const schemas: Readonly<Record<string, unknown>> = {
  "serve.init": initInput,
  "serve.register": registerInput,
  "serve.device-mint": mintInput,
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
    ]);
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
    expect(readdirSync(tamperedDest)).toEqual([]);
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
