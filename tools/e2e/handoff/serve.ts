import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { writePrivateTextAtomic } from "../../../src/adapters/fs/durable-io.ts";
import { Project } from "../../../cloud/src/project.ts";
import {
  explainIntentConflict,
  resolveIntent,
} from "../../../cloud/src/mcp-idempotency.ts";
import { MCP_TOOLS, mcpCommandBody } from "../../../cloud/src/mcp-read.ts";
import { BLOCK_TOOLS } from "../../../cloud/src/mcp-blocks.ts";
import { MEMORY_TOOLS } from "../../../cloud/src/mcp-memory.ts";
import { serveStorageFor } from "../../../cloud/src/serve-bridge.ts";
import type { SqlDatabase, SqlRow } from "../../../src/ports/store.ts";

const PROJECT = "a";
const LOOPBACK = "127.0.0.1";
const OWNER_TTL_MS = 60_000;
const MAX_COMMAND_BYTES = 512 * 1024;
const STATE_FILE = "project.json";
const DATABASE_FILE = "project.sqlite";
const PRINCIPAL_PATTERN = /^[!-~]{1,200}$/;
const TOOL_OPS = new Map(
  [...MCP_TOOLS, ...MEMORY_TOOLS, ...BLOCK_TOOLS].map((tool) => [
    tool.name,
    tool.op,
  ]),
);

export interface HandoffServeOptions {
  readonly stateDir: string;
  readonly port?: number;
  readonly hostname?: string;
}

export interface HandoffServer {
  readonly url: string;
  readonly stateDir: string;
  close(): Promise<void>;
}

type StateIdentity = {
  readonly sealKey: string;
  readonly objectId: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const refusal = (status: number, code: string, message: string): Response =>
  Response.json({ ok: false, error: { code, message } }, { status });

function openDatabase(path: string): {
  readonly db: SqlDatabase;
  close(): void;
} {
  const raw = new Database(path, {
    create: true,
    readwrite: true,
    safeIntegers: true,
    strict: true,
  });
  const prepare = (sql: string) => {
    const statement = raw.prepare(sql);
    statement.safeIntegers(true);
    return statement;
  };
  const db: SqlDatabase = {
    exec(sql) {
      raw.exec(sql);
    },
    run(sql, params = []) {
      const statement = prepare(sql);
      try {
        const result = statement.run(...(params as never[]));
        return {
          changes: Number(result.changes),
          lastInsertRowid: result.lastInsertRowid,
        };
      } finally {
        statement.finalize();
      }
    },
    get(sql, params = []) {
      const statement = prepare(sql);
      try {
        return (statement.get(...(params as never[])) ?? undefined) as
          SqlRow | undefined;
      } finally {
        statement.finalize();
      }
    },
    all(sql, params = []) {
      const statement = prepare(sql);
      try {
        return statement.all(...(params as never[])) as SqlRow[];
      } finally {
        statement.finalize();
      }
    },
    prepare(sql, params = []) {
      const statement = prepare(sql);
      let finished = false;
      const finish = (): void => {
        if (finished) return;
        finished = true;
        statement.finalize();
      };
      return {
        columnCount: statement.columnNames.length,
        all() {
          try {
            return statement.all(...(params as never[])) as SqlRow[];
          } finally {
            finish();
          }
        },
        run() {
          try {
            const result = statement.run(...(params as never[]));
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
    transaction(body) {
      raw.exec("BEGIN IMMEDIATE");
      try {
        const result = body();
        raw.exec("COMMIT");
        return result;
      } catch (error) {
        raw.exec("ROLLBACK");
        throw error;
      }
    },
  };
  return { db, close: () => raw.close(true) };
}

function stateIdentity(stateDir: string): StateIdentity {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const path = join(stateDir, STATE_FILE);
  if (!existsSync(path)) {
    const identity = {
      version: 1,
      sealKey: randomBytes(32).toString("base64url"),
      objectId: randomBytes(32).toString("hex"),
    };
    writePrivateTextAtomic(path, `${JSON.stringify(identity)}\n`);
    return identity;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("Handoff state identity is malformed");
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    typeof parsed.sealKey !== "string" ||
    typeof parsed.objectId !== "string" ||
    !/^[0-9a-f]{64}$/.test(parsed.objectId)
  )
    throw new Error("Handoff state identity is malformed");
  return { sealKey: parsed.sealKey, objectId: parsed.objectId };
}

function outsideRepo(stateDir: string): string {
  const root = realpathSync(
    fileURLToPath(new URL("../../../", import.meta.url)),
  );
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const resolved = realpathSync(resolve(stateDir));
  const delta = relative(root, resolved);
  const outside =
    delta === ".." || delta.startsWith(`..${sep}`) || isAbsolute(delta);
  if (!outside) throw new Error("Handoff state must be outside the repository");
  return resolved;
}

function projectFor(
  storage: ReturnType<typeof serveStorageFor>,
  identity: StateIdentity,
): Project {
  const objectId = { toString: () => identity.objectId };
  return new Project(
    { storage, testV3: true, id: objectId },
    {
      V3_SEAL_KEY: identity.sealKey,
      FORGE_CLOUD_PROJECT: PROJECT,
      FORGE_V3_PROJECTS: PROJECT,
      FORGE_CLOUD_ID_PREFIX: "forge",
      PROJECTS: {
        idFromName: (name: string) =>
          name === PROJECT ? identity.objectId : `other:${name}`,
      },
      DIRECTORY: {
        idFromName: (name: string) => name,
        get: () => ({
          fetch: () =>
            Promise.resolve(
              Response.json({ ok: true, value: { active: true } }),
            ),
        }),
      },
    },
  );
}

async function provision(project: Project): Promise<void> {
  const response = await project.fetch(
    new Request(`http://${LOOPBACK}/p/${PROJECT}/test-v3`, {
      method: "POST",
      body: "{}",
    }),
  );
  if (!response.ok)
    throw new Error(`Cloud v3 provision failed with status ${response.status}`);
}

function parseBody(text: string):
  | {
      readonly tool: string;
      readonly input: Record<string, unknown>;
      readonly principal: string;
    }
  | Response {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return refusal(400, "INPUT_INVALID", "body must be JSON");
  }
  if (!isRecord(parsed))
    return refusal(400, "INPUT_INVALID", "body must be a JSON object");
  const { tool, input, principal } = parsed;
  if (typeof tool !== "string" || tool === "" || tool.length > 128)
    return refusal(400, "INPUT_INVALID", "tool must be a bounded string");
  if (!isRecord(input))
    return refusal(400, "INPUT_INVALID", "input must be a JSON object");
  if (typeof principal !== "string" || !PRINCIPAL_PATTERN.test(principal))
    return refusal(
      400,
      "INPUT_INVALID",
      "principal must be 1-200 printable ASCII characters without spaces",
    );
  return { tool, input, principal };
}

async function command(project: Project, request: Request): Promise<Response> {
  const length = Number(request.headers.get("content-length"));
  if (Number.isFinite(length) && length > MAX_COMMAND_BYTES)
    return refusal(413, "INPUT_INVALID", "body is over 524288 bytes");
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_COMMAND_BYTES)
    return refusal(413, "INPUT_INVALID", "body is over 524288 bytes");
  const parsed = parseBody(text);
  if (parsed instanceof Response) return parsed;
  const op = TOOL_OPS.get(parsed.tool) ?? parsed.tool;
  const resolved = await resolveIntent(PROJECT, op, parsed.input);
  if (resolved.kind === "invalid")
    return refusal(400, "INPUT_INVALID", resolved.message);
  const input = resolved.kind === "keyed" ? resolved.input : parsed.input;
  const requestId =
    resolved.kind === "keyed"
      ? resolved.requestId
      : `mcp-${crypto.randomUUID()}`;
  const owner = `oauth-owner:${parsed.principal}`;
  const forwarded = await project.fetch(
    new Request(`http://${LOOPBACK}/p/${PROJECT}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forge-Owner": owner,
        "X-Forge-Owner-Expires": String(Date.now() + OWNER_TTL_MS),
      },
      body: mcpCommandBody(op, input, parsed.principal, requestId),
    }),
  );
  return resolved.kind === "keyed"
    ? explainIntentConflict(forwarded)
    : forwarded;
}

export async function startHandoffServer(
  options: HandoffServeOptions,
): Promise<HandoffServer> {
  const hostname = options.hostname ?? LOOPBACK;
  const port = options.port ?? 0;
  if (hostname !== LOOPBACK)
    throw new Error("Handoff server binds only to 127.0.0.1");
  if (!Number.isInteger(port) || port < 0 || port > 65_535)
    throw new Error("Handoff server port must be an integer from 0 to 65535");
  const stateDir = outsideRepo(options.stateDir);
  const identity = stateIdentity(stateDir);
  const opened = openDatabase(join(stateDir, DATABASE_FILE));
  try {
    const project = projectFor(serveStorageFor(opened.db), identity);
    await provision(project);
    const server = Bun.serve({
      hostname,
      port,
      development: false,
      maxRequestBodySize: MAX_COMMAND_BYTES + 4096,
      fetch(request, server) {
        const remote = server.requestIP(request);
        if (remote?.address !== LOOPBACK)
          return refusal(
            403,
            "AUTH_FORBIDDEN",
            "Only loopback clients are admitted",
          );
        const pathname = new URL(request.url).pathname;
        if (pathname !== "/command")
          return refusal(404, "NOT_FOUND", "Not found");
        if (request.method !== "POST")
          return refusal(405, "INPUT_INVALID", "POST is required");
        return command(project, request);
      },
      error() {
        return refusal(500, "INTERNAL", "Server error");
      },
    });
    let closed = false;
    return {
      url: `http://${LOOPBACK}:${server.port}`,
      stateDir,
      async close() {
        if (closed) return;
        closed = true;
        try {
          await server.stop(true);
        } finally {
          opened.close();
        }
      },
    };
  } catch (error) {
    opened.close();
    throw error;
  }
}

if (import.meta.main) {
  const stateDir =
    process.argv[2] ?? mkdtempSync(join(tmpdir(), "forge-handoff-"));
  const port = process.argv[3] === undefined ? 0 : Number(process.argv[3]);
  const server = await startHandoffServer({ stateDir, port });
  console.log(JSON.stringify({ url: server.url }));
}
