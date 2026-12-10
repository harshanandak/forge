import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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
import initInput from "../../src/blocks/serve/schemas/init-input.json" with { type: "json" };
import registerInput from "../../src/blocks/serve/schemas/register-input.json" with { type: "json" };
import mintInput from "../../src/blocks/serve/schemas/device-mint-input.json" with { type: "json" };
import revokeInput from "../../src/blocks/serve/schemas/device-revoke-input.json" with { type: "json" };
import startInput from "../../src/blocks/serve/schemas/start-input.json" with { type: "json" };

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
  "serve.device-revoke": revokeInput,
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
  options?: { dryRun?: boolean; signal?: AbortSignal },
): Promise<ResultEnvelope> => {
  const handler = foreground.get(op)!;
  const request: InvocationRequest = {
    schemaVersion: "forge.invocation/1",
    requestId: `test-${op}`,
    op,
    input,
    caller: "human",
    context: {},
    ...(options?.dryRun === undefined ? {} : { dryRun: options.dryRun }),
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

const withTempDir = async (
  run: (root: string) => Promise<void>,
): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "forge-serve-commands-"));
  try {
    await run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const resultOf = (envelope: ResultEnvelope): Record<string, unknown> =>
  envelope.result as Record<string, unknown>;

test("dry-run init creates nothing", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    expect(
      await codeOf(() => invoke("serve.init", { dataDir }, { dryRun: true })),
    ).toBe("UNAVAILABLE");
    expect(existsSync(dataDir)).toBeFalse();
  });
}, 30_000);

test("register and start refuse an uninitialised directory", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    expect(
      await codeOf(() =>
        invoke("serve.register", { dataDir, project: "proj" }),
      ),
    ).toBe("INPUT_INVALID");
    expect(
      await codeOf(() => invoke("serve.start", { dataDir, port: 0 })),
    ).toBe("INPUT_INVALID");
  });
}, 30_000);

test("init, register, device-mint and device-revoke handlers run end to end", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    const init = await invoke("serve.init", { dataDir });
    expect(init.ok).toBeTrue();
    expect(init.warnings).toEqual([]);
    const adminToken = resultOf(init).adminToken;
    expect(typeof adminToken).toBe("string");
    expect(String(adminToken)).not.toBe("");
    const registered = await invoke("serve.register", {
      dataDir,
      project: "proj",
    });
    expect(resultOf(registered).project).toBe("proj");
    expect(resultOf(registered).path).toBe(join(dataDir, "proj.sqlite"));
    const minted = await invoke("serve.device-mint", {
      dataDir,
      project: "proj",
      device: "laptop",
      session: "s1",
      ttlMs: 60_000,
    });
    const mint = resultOf(minted);
    expect(String(mint.token)).toMatch(/^fct_[0-9a-f]{16}\.[A-Za-z0-9_-]{43}$/);
    expect(mint.device).toBe("laptop");
    const revoked = await invoke("serve.device-revoke", {
      dataDir,
      project: "proj",
      id: mint.id,
    });
    expect(resultOf(revoked).revoked).toBe(mint.id);
  });
}, 30_000);

test("register refuses an uppercase project id", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    await invoke("serve.init", { dataDir });
    expect(
      await codeOf(() =>
        invoke("serve.register", { dataDir, project: "Proj" }),
      ),
    ).toBe("INPUT_INVALID");
    expect(existsSync(join(dataDir, "Proj.sqlite"))).toBeFalse();
  });
}, 30_000);

test("device-mint and device-revoke refuse an unregistered project", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    await invoke("serve.init", { dataDir });
    expect(
      await codeOf(() =>
        invoke("serve.device-mint", {
          dataDir,
          project: "ghost",
          device: "laptop",
          session: "s1",
          ttlMs: 60_000,
        }),
      ),
    ).toBe("INPUT_INVALID");
    expect(
      await codeOf(() =>
        invoke("serve.device-revoke", {
          dataDir,
          project: "ghost",
          id: "0".repeat(16),
        }),
      ),
    ).toBe("INPUT_INVALID");
  });
}, 30_000);
