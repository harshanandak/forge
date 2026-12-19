import { FEEDBACK_TOOL } from "./mcp-feedback.ts";
import { BLOCK_TOOLS } from "./mcp-blocks.ts";
import {
  ifNoneMatchMatches,
  notModifiedResponse,
  weakEtag,
} from "./mcp-etag.ts";
import { MEMORY_TOOLS } from "./mcp-memory.ts";
import { MCP_TOOLS, type McpTool } from "./mcp-read.ts";

const TOOLS: readonly McpTool[] = [
  ...MCP_TOOLS,
  ...MEMORY_TOOLS,
  ...BLOCK_TOOLS,
  FEEDBACK_TOOL,
];

const MAX_BODY = 65_536;
const LATEST = "2025-11-25";
const SUPPORTED: readonly string[] = [LATEST, "2025-06-18", "2025-03-26"];

type Id = string | number | null;

export type McpRun = (
  op: string,
  input: unknown,
  toolName?: string,
) => Promise<Response>;

export interface McpToolPolicy {
  allows(name: string): boolean;
  called(name: string, allowed: boolean): void | Promise<void>;
}

const reply = (
  id: Id,
  body: Record<string, unknown>,
  status = 200,
  headers?: Readonly<Record<string, string>>,
): Response =>
  Response.json(
    { jsonrpc: "2.0", id, ...body },
    { status, ...(headers === undefined ? {} : { headers }) },
  );

const failure = (
  id: Id,
  code: number,
  message: string,
  status = 200,
): Response => reply(id, { error: { code, message } }, status);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const textOr = (value: unknown, fallback: string): string =>
  typeof value === "string" ? value : fallback;

async function readBounded(request: Request): Promise<string | undefined> {
  const body: ReadableStream<Uint8Array> | null = request.body;
  if (body === null) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const joined = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    joined.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(joined);
}

async function callTool(
  id: Id,
  params: unknown,
  run: McpRun,
  tools: readonly McpTool[],
  policy?: McpToolPolicy,
): Promise<Response> {
  if (!isObject(params) || typeof params.name !== "string")
    return failure(id, -32602, "Invalid params");
  const tool = tools.find((entry) => entry.name === params.name);
  const allowed = policy?.allows(params.name) ?? true;
  await policy?.called(tool === undefined ? "unknown" : params.name, allowed);
  if (!allowed)
    return failure(id, -32000, "Tool is forbidden for this identity", 403);
  const input = params.arguments ?? {};
  if (tool === undefined || !isObject(input))
    return failure(id, -32602, "Unknown tool or invalid arguments");
  let answer: Response;
  try {
    answer = await run(tool.op, input, params.name);
  } catch {
    return failure(id, -32603, "Internal error", 500);
  }
  const envelope = (await answer.json().catch(() => undefined)) as
    | {
        ok?: boolean;
        result?: unknown;
        error?: { code?: unknown; message?: unknown };
      }
    | undefined;
  if (envelope === undefined) return failure(id, -32603, "Internal error", 500);
  if (envelope.ok === true)
    return reply(id, {
      result: {
        content: [{ type: "text", text: JSON.stringify(envelope.result) }],
        ...(isObject(envelope.result)
          ? { structuredContent: envelope.result }
          : {}),
        isError: false,
      },
    });
  if (tool.op === FEEDBACK_TOOL.op && isObject(envelope.result))
    return reply(id, {
      result: {
        content: [{ type: "text", text: JSON.stringify(envelope.result) }],
        structuredContent: envelope.result,
        isError: true,
      },
    });
  return reply(id, {
    result: {
      content: [
        {
          type: "text",
          text: `${textOr(envelope.error?.code, "ERROR")}: ${textOr(envelope.error?.message, "The command failed")}`,
        },
      ],
      isError: true,
    },
  });
}

const MAX_LIST_LIMIT = 100;

const encodeCursor = (offset: number): string =>
  btoa(`v1:${offset}`)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

function decodeCursor(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value))
    return undefined;
  let decoded: string;
  try {
    const standard = value.replaceAll("-", "+").replaceAll("_", "/");
    decoded = atob(standard + "=".repeat((4 - (standard.length % 4)) % 4));
  } catch {
    return undefined;
  }
  const match = /^v1:(0|[1-9][0-9]*)$/.exec(decoded);
  if (match === null) return undefined;
  const offset = Number(match[1]);
  return Number.isSafeInteger(offset) ? offset : undefined;
}

function inputKeysOf(tool: McpTool): readonly string[] {
  const properties = tool.inputSchema.properties;
  return isObject(properties) ? Object.keys(properties) : [];
}

function listTools(
  request: Request,
  id: Id,
  params: unknown,
  tools: readonly McpTool[],
  policy?: McpToolPolicy,
): Response {
  if (params !== undefined && !isObject(params))
    return failure(id, -32602, "Invalid params");
  const input = params ?? {};
  const mode = input.mode === undefined ? "full" : input.mode;
  if (mode !== "full" && mode !== "compact")
    return failure(id, -32602, "Invalid params");
  const limit = input.limit;
  if (
    limit !== undefined &&
    (typeof limit !== "number" ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_LIST_LIMIT)
  )
    return failure(id, -32602, "Invalid params");
  let offset = 0;
  if (input.cursor !== undefined) {
    const decoded = decodeCursor(input.cursor);
    if (decoded === undefined) return failure(id, -32602, "Invalid cursor");
    offset = decoded;
  }
  const visible = tools.filter((tool) => policy?.allows(tool.name) ?? true);
  if (offset > visible.length) return failure(id, -32602, "Invalid cursor");
  const projected = visible.map((tool) =>
    mode === "compact"
      ? {
          name: tool.name,
          description: tool.description,
          inputKeys: inputKeysOf(tool),
        }
      : {
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: tool.annotations,
        },
  );
  const page =
    limit === undefined
      ? projected.slice(offset)
      : projected.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  const nextCursor =
    nextOffset < projected.length ? encodeCursor(nextOffset) : undefined;
  const etag = weakEtag({ mode, tools: page, nextCursor: nextCursor ?? null });
  const headers = { ETag: etag, "Cache-Control": "no-store" };
  if (ifNoneMatchMatches(request.headers.get("if-none-match"), etag))
    return notModifiedResponse(etag, headers);
  return reply(
    id,
    {
      result: {
        tools: page,
        ...(nextCursor === undefined ? {} : { nextCursor }),
      },
    },
    200,
    headers,
  );
}

export async function mcpRpc(
  request: Request,
  run: McpRun,
  policy?: McpToolPolicy,
  options?: {
    readonly tools?: readonly McpTool[];
    readonly visibleTools?: readonly McpTool[];
  },
): Promise<Response> {
  const tools = options?.tools ?? TOOLS;
  const visible = options?.visibleTools ?? tools;
  const text = await readBounded(request);
  if (text === undefined)
    return failure(null, -32600, "Request too large", 413);
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return failure(null, -32700, "Parse error", 400);
  }
  if (
    !isObject(message) ||
    message.jsonrpc !== "2.0" ||
    typeof message.method !== "string"
  )
    return failure(null, -32600, "Invalid request", 400);
  const hasId = "id" in message;
  const id = message.id;
  if (hasId && typeof id !== "string" && typeof id !== "number" && id !== null)
    return failure(null, -32600, "Invalid request", 400);
  if (!hasId) return new Response(null, { status: 202 });
  const answerId = id as Id;
  const { method, params } = message as { method: string; params?: unknown };
  if (method === "initialize") {
    const asked = isObject(params) ? params.protocolVersion : undefined;
    return reply(answerId, {
      result: {
        protocolVersion:
          typeof asked === "string" && SUPPORTED.includes(asked)
            ? asked
            : LATEST,
        capabilities: { tools: {} },
        serverInfo: { name: "forge", version: "1" },
      },
    });
  }
  if (method === "ping") return reply(answerId, { result: {} });
  if (method === "tools/list")
    return listTools(request, answerId, params, visible, policy);
  if (method === "tools/call")
    return callTool(answerId, params, run, tools, policy);
  return failure(answerId, -32601, "Method not found");
}
