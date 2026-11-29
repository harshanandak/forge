import {
  createMcpHandler,
  isJsonContentType,
  isJSONRPCErrorResponse,
  isJSONRPCRequest,
  isLegacyRequest,
  WebStandardStreamableHTTPServerTransport,
  type McpRequestContext,
  ProtocolError,
  Server,
  type StandardSchemaV1,
} from "@modelcontextprotocol/server";
import { Ajv } from "@modelcontextprotocol/server/validators/ajv";
import type { Caller, HubCore } from "../contract/core.ts";
import {
  ASK_DELIVERY_PENDING,
  LIMITS,
  MCP_SERVER_NAME,
  MCP_TOOL_NAMES,
  SEND_APPROVAL_STATE_UNSAVED,
  SEND_POST_FAILED,
  TOOL_INPUT_SCHEMAS,
  enabledToolNames,
  type HubWarning,
  type McpToolName,
} from "../contract/mcp.ts";
import type { RemoteDeps } from "../contract/runtime.ts";
import { readBody } from "./hook-routes.ts";
import { internalFailure, operation, refusal, type Call } from "./responses.ts";

const noCredential = -32099;
const messages: Readonly<Record<number, string>> = {
  [-32700]: "Parse error",
  [-32600]: "Invalid request",
  [-32601]: "Method not found",
  [-32602]: "Invalid params",
};
function rpcError(
  status: number,
  id: unknown,
  code: number,
  message = messages[code] ?? "Request rejected",
) {
  const correlation =
    typeof id === "number" || typeof id === "string" ? id : null;
  return Response.json(
    { jsonrpc: "2.0", id: correlation, error: { code, message } },
    { status },
  );
}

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

type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };
type Input<N extends McpToolName> = Parameters<HubCore[N]>[1];
const isToolName = (name: string): name is McpToolName =>
  MCP_TOOL_NAMES.some((tool) => tool === name);

const waitGraceMs = 2_000;
const legacyKey = (caller: Caller, id: string | number) =>
  JSON.stringify([caller.tokenId, id]);

export function mcpHandler(
  { config, core, log }: RemoteDeps,
  shutdown: AbortSignal,
  auth: { person(request: Request): Caller | undefined },
  make = createMcpHandler,
) {
  const ajv = new Ajv({ allErrors: true });
  const legacyWaits = new Map<string, Set<AbortController>>();
  const admittedWrites = new Set<Promise<unknown>>();
  function admitted<T>(write: Promise<T>): Promise<T> {
    admittedWrites.add(write);
    return write.finally(() => admittedWrites.delete(write));
  }
  const advertised =
    config.chat?.adapter === "telegram"
      ? MCP_TOOL_NAMES.filter((name) => name !== "reply")
      : enabledToolNames(
          config.chat?.adapter !== "off" && config.slack.mode !== "off",
        );
  function tool<N extends McpToolName, O>(
    name: N,
    run: Call<Caller, Input<N>, O>,
    warns?: (value: O, input: Input<N>) => readonly HubWarning[],
  ) {
    const validate = ajv.compile<Input<N>>(TOOL_INPUT_SCHEMAS[name]);
    return operation(log, `hub.${name}`, validate, run, warns);
  }
  const tools = {
    hello: tool("hello", (caller, value) => core.hello(caller, value)),
    inbox: tool("inbox", (caller, value) => core.inbox(caller, value)),
    ask: tool(
      "ask",
      (caller, value) => admitted(core.ask(caller, value)),
      ({ pendingTo }) => (pendingTo.length ? [ASK_DELIVERY_PENDING] : []),
    ),
    wait: tool("wait", (caller, value, signal) => {
      const timeout = (value.timeoutMs ?? LIMITS.waitDefaultMs) + waitGraceMs;
      return core.wait(
        caller,
        value,
        AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      );
    }),
    reply: tool("reply", (caller, value) =>
      admitted(core.reply(caller, value)),
    ),
    report: tool("report", (caller, value) =>
      admitted(core.report(caller, value)),
    ),
    send: tool(
      "send",
      (caller, value) => admitted(core.send(caller, value)),
      ({ threadPost, approvalStateUnsaved }, { conversationId }) => {
        if (approvalStateUnsaved) return [SEND_APPROVAL_STATE_UNSAVED];
        return threadPost === "failed" && conversationId !== undefined
          ? [SEND_POST_FAILED]
          : [];
      },
    ),
  };
  function factory(
    { authInfo, requestInfo }: McpRequestContext,
    legacySignal?: AbortSignal,
  ) {
    const caller = authInfo?.extra?.caller as Caller | undefined;
    if (!caller || !requestInfo)
      throw new ProtocolError(-32603, "Missing authenticated caller");
    const server = new Server(
      { name: MCP_SERVER_NAME, version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler("tools/list", () => ({
      tools: advertised.map((name) => {
        const schema = TOOL_INPUT_SCHEMAS[name];
        return {
          name,
          inputSchema: structuredClone(schema) as Mutable<typeof schema>,
          annotations: { readOnlyHint: false, destructiveHint: false },
        };
      }),
    }));
    server.setRequestHandler(
      "tools/call",
      { params: rawToolParams },
      async (params, ctx) => {
        const { name, arguments: value } = params;
        if (!isToolName(name)) throw new ProtocolError(-32602, "Unknown tool");
        const signal = AbortSignal.any([
          requestInfo.signal,
          shutdown,
          ctx.mcpReq.signal,
          ...(legacySignal ? [legacySignal] : []),
        ]);
        const current = !signal.aborted && auth.person(requestInfo);
        if (signal.aborted)
          throw new ProtocolError(-32000, "Request cancelled");
        if (!current || current.tokenId !== caller.tokenId)
          throw new ProtocolError(noCredential, "Unauthenticated");
        const result = await tools[name](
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
  });
  return {
    async fetch(request: Request, caller: Caller) {
      const signal = AbortSignal.any([request.signal, shutdown]);
      if (signal.aborted) return refusal(503);
      if (!isJsonContentType(request.headers.get("content-type") ?? ""))
        return refusal(415);
      const body = await readBody(request, signal).catch(() => null);
      if (signal.aborted) return refusal(503);
      if (body === undefined) return refusal(413);
      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(body ?? "");
      } catch {
        return rpcError(400, null, -32700);
      }
      if (Array.isArray(parsedBody)) return rpcError(400, null, -32600);
      const { method, id, params } = fields(parsedBody) ?? {};
      if (method === "subscriptions/listen") return rpcError(404, id, -32601);
      const old = await isLegacyRequest(request, parsedBody);
      if (signal.aborted) return refusal(503);
      const authInfo = {
        token: caller.tokenId,
        clientId: caller.person.personId,
        scopes: [],
        extra: { caller },
      };
      const options = { authInfo, parsedBody };
      async function legacy() {
        const wait = method === "tools/call" && fields(params)?.name === "wait";
        const key =
          wait && isJSONRPCRequest(parsedBody)
            ? legacyKey(caller, parsedBody.id)
            : undefined;
        const cancelWait = key ? new AbortController() : undefined;
        const active = cancelWait
          ? AbortSignal.any([signal, cancelWait.signal])
          : signal;
        const server = factory(
          { era: "legacy", authInfo, requestInfo: request },
          cancelWait?.signal,
        );
        server.setNotificationHandler(
          "notifications/cancelled",
          ({ params }) => {
            if (params.requestId === undefined) return;
            const current = auth.person(request);
            if (current?.tokenId !== caller.tokenId) return;
            const candidates = legacyWaits.get(
              legacyKey(caller, params.requestId),
            );
            const live = [...(candidates ?? [])].filter(
              ({ signal }) => !signal.aborted,
            );
            if (live.length === 1) live[0]?.abort();
          },
        );
        const transport = new WebStandardStreamableHTTPServerTransport({
          enableJsonResponse: true,
        });
        const aborted = Promise.withResolvers<Response>();
        const onAbort = () => {
          cancelWait?.abort();
          aborted.resolve(refusal(503));
        };
        const pending = key
          ? (legacyWaits.get(key) ?? new Set<AbortController>())
          : undefined;
        if (key && pending && cancelWait) {
          pending.add(cancelWait);
          legacyWaits.set(key, pending);
        }
        active.addEventListener("abort", onAbort, { once: true });
        try {
          await server.connect(transport);
          if (active.aborted) return refusal(503);
          return await Promise.race([
            aborted.promise,
            transport.handleRequest(request, options),
          ]);
        } finally {
          if (key && pending && cancelWait) {
            pending.delete(cancelWait);
            if (pending.size === 0) legacyWaits.delete(key);
          }
          active.removeEventListener("abort", onAbort);
          await server.close();
        }
      }
      const response = await (old ? legacy() : modern.fetch(request, options));
      if (signal.aborted) return refusal(503);
      if (!isJsonContentType(response.headers.get("content-type") ?? ""))
        return response;
      const payload: unknown = await response.clone().json();
      if (!isJSONRPCErrorResponse(payload)) return response;
      const { code, message } = payload.error;
      if (code === noCredential) return refusal(401, "UNAUTHENTICATED");
      if (code === -32603 && !(old && method === "initialize" && response.ok))
        return internalFailure(log);
      const fixed = code === -32603 ? -32602 : code;
      const unknown = code === -32602 && message === "Unknown tool";
      return rpcError(
        response.status,
        payload.id,
        fixed,
        unknown ? message : undefined,
      );
    },
    async close() {
      try {
        await modern.close();
      } finally {
        await Promise.allSettled(admittedWrites);
      }
    },
  };
}
