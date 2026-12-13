import { FEEDBACK_TOOL } from "./mcp-feedback.ts";
import { MCP_TOOLS, type McpTool } from "./mcp-read.ts";

const TOOLS: readonly McpTool[] = [...MCP_TOOLS, FEEDBACK_TOOL];

const MAX_BODY = 65_536;
const LATEST = "2025-11-25";
const SUPPORTED: readonly string[] = [LATEST, "2025-06-18", "2025-03-26"];

type Id = string | number | null;

export type McpRun = (op: string, input: unknown) => Promise<Response>;

export interface McpToolPolicy {
  allows(name: string): boolean;
  called(name: string, allowed: boolean): void | Promise<void>;
}

const reply = (id: Id, body: Record<string, unknown>, status = 200): Response =>
  Response.json({ jsonrpc: "2.0", id, ...body }, { status });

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
    answer = await run(tool.op, input);
  } catch {
    return failure(id, -32603, "Internal error", 500);
  }
  const envelope = (await answer.json().catch(() => undefined)) as
    | {
        ok?: boolean;
        status?: unknown;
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
  const status =
    typeof envelope.status === "number" &&
    envelope.status >= 400 &&
    envelope.status < 600
      ? envelope.status
      : 200;
  return reply(
    id,
    {
      result: {
        content: [
          {
            type: "text",
            text: `${textOr(envelope.error?.code, "ERROR")}: ${textOr(envelope.error?.message, "The command failed")}`,
          },
        ],
        isError: true,
      },
    },
    status,
  );
}

export async function mcpRpc(
  request: Request,
  run: McpRun,
  policy?: McpToolPolicy,
  options?: { readonly tools?: readonly McpTool[] },
): Promise<Response> {
  const tools = options?.tools ?? TOOLS;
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
    return reply(answerId, {
      result: {
        tools: tools
          .filter((tool) => policy?.allows(tool.name) ?? true)
          .map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
            annotations: { readOnlyHint: tool.readOnly },
          })),
      },
    });
  if (method === "tools/call")
    return callTool(answerId, params, run, tools, policy);
  return failure(answerId, -32601, "Method not found");
}
