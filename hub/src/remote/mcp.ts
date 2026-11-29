import {
  createMcpHandler,
  isJsonContentType,
  isLegacyRequest,
  readRequestBody,
  WebStandardStreamableHTTPServerTransport,
  type AuthInfo,
  type McpRequestContext,
  ProtocolError,
  Server,
  type StandardSchemaV1,
} from "@modelcontextprotocol/server";
import { Ajv } from "@modelcontextprotocol/server/validators/ajv";
import type { Caller } from "../contract/core.ts";
import {
  LIMITS,
  MCP_SERVER_NAME,
  TOOL_INPUT_SCHEMAS,
  type HelloInput,
} from "../contract/mcp.ts";
import type { RemoteDeps } from "../contract/runtime.ts";
import { operation, refusal } from "./responses.ts";

function fields(value: unknown) {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

const rawToolParams: StandardSchemaV1<
  unknown,
  { name: string; arguments: unknown }
> = {
  "~standard": {
    version: 1,
    vendor: "forge-hub",
    validate(input) {
      const params = fields(input);
      if (typeof params?.name !== "string")
        return { issues: [{ message: "Expected a tool name" }] };
      return { value: { name: params.name, arguments: params.arguments } };
    },
  },
};

function isCaller(value: unknown): value is Caller {
  const caller = fields(value);
  const person = fields(caller?.person);
  return (
    typeof caller?.tokenId === "string" &&
    typeof person?.personId === "string" &&
    typeof person.displayName === "string" &&
    (!("slackUserId" in person) || typeof person.slackUserId === "string")
  );
}

type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };

export function mcpHandler(
  { core, log }: RemoteDeps,
  shutdown: AbortSignal,
  make = createMcpHandler,
) {
  const schema = TOOL_INPUT_SCHEMAS.hello;
  const validate = new Ajv({ allErrors: true }).compile<HelloInput>(schema);
  const hello = operation(log, "hub.hello", validate, (caller: Caller, value) =>
    core.hello(caller, value),
  );
  function factory({ authInfo, requestInfo }: McpRequestContext) {
    const caller = authInfo?.extra?.caller;
    if (!isCaller(caller) || !requestInfo)
      throw new ProtocolError(-32603, "Missing authenticated caller");
    const server = new Server(
      { name: MCP_SERVER_NAME, version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler("tools/list", () => ({
      tools: [
        {
          name: "hello",
          inputSchema: structuredClone(schema) as Mutable<typeof schema>,
          annotations: { readOnlyHint: false, destructiveHint: false },
        },
      ],
    }));
    server.setRequestHandler(
      "tools/call",
      { params: rawToolParams },
      async (params, ctx) => {
        const { name, arguments: value } = params;
        if (name !== "hello") throw new ProtocolError(-32602, "Unknown tool");
        const signal = AbortSignal.any([
          requestInfo.signal,
          shutdown,
          ctx.mcpReq.signal,
        ]);
        if (signal.aborted)
          throw new ProtocolError(-32000, "Request cancelled");
        const result = await hello(
          caller,
          value === undefined ? {} : value,
          signal,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
          isError: !result.ok,
        };
      },
    );
    return server;
  }

  const modern = make(factory, {
    legacy: "reject",
    responseMode: "json",
    maxRequestBodySize: LIMITS.bodyBytes,
    onerror: () => undefined,
  });
  return {
    async fetch(request: Request, authInfo: AuthInfo) {
      if (!isJsonContentType(request.headers.get("content-type") ?? ""))
        return refusal(415);
      const signal = AbortSignal.any([request.signal, shutdown]);
      const body = await readRequestBody(request, LIMITS.bodyBytes).catch(
        () => null,
      );
      if (signal.aborted) return refusal(503);
      if (body?.tooLarge) return refusal(413);
      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(body?.text ?? "");
      } catch {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          },
          { status: 400 },
        );
      }
      if (!(await isLegacyRequest(request, parsedBody)))
        return signal.aborted
          ? refusal(503)
          : modern.fetch(request, { authInfo, parsedBody });
      if (signal.aborted) return refusal(503);
      const server = factory({ era: "legacy", authInfo, requestInfo: request });
      const transport = new WebStandardStreamableHTTPServerTransport({
        enableJsonResponse: true,
      });
      const aborted = Promise.withResolvers<Response>();
      const onAbort = () => aborted.resolve(refusal(503));
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        await server.connect(transport);
        if (signal.aborted) return refusal(503);
        return await Promise.race([
          aborted.promise,
          transport.handleRequest(request, { authInfo, parsedBody }),
        ]);
      } finally {
        signal.removeEventListener("abort", onAbort);
        await server.close();
      }
    },
    close: () => modern.close(),
  };
}
