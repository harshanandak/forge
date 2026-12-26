import { Readable, Writable } from "node:stream";
import {
  Server,
  ProtocolError,
  ResourceNotFoundError,
  specTypeSchemas,
} from "@modelcontextprotocol/server";
import {
  serveStdio,
  StdioServerTransport,
} from "@modelcontextprotocol/server/stdio";
import { mcpObjectInput } from "../../contract/mcp.ts";
import { SkillCatalogLimit } from "../../contract/skill-resource.ts";
import type {
  McpTransportPrompts,
  McpTransportPort,
} from "../../ports/mcp-transport.ts";
import type { ContextResourceProvider } from "../../ports/context-resources.ts";
import type {
  SkillResourceFile,
  SkillResourceProvider,
} from "../../ports/skill-resources.ts";
import type { FailureEnvelope } from "../../generated/types.ts";

const MCP_TOOL_CONCURRENCY_LIMIT = 8;
const MCP_BUSY: FailureEnvelope = {
  ok: false,
  status: "FAIL",
  error: {
    code: "MCP_BUSY",
    message: `Forge is running ${MCP_TOOL_CONCURRENCY_LIMIT} MCP tool calls. Wait for a call to finish, then retry.`,
    retry: "safe",
    disposition: { retry: "safe" },
  },
  warnings: [],
};

const PRIVATE_RESOURCE = {
  resultType: "complete",
  ttlMs: 0,
  cacheScope: "private",
} as const;
const SKILL_CAPABILITIES = {
  resources: {},
  extensions: { "io.modelcontextprotocol/skills": {} },
};
const CONTEXT_ORIENT_TEMPLATE = "forge-context://orient/{issue}";

function resourceMimeType(path: string): string {
  return /\.md$/i.test(path) ? "text/markdown" : "application/octet-stream";
}

function resourceText(bytes: Uint8Array): string | undefined {
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    return decoder.decode(bytes);
  } catch {
    return undefined;
  }
}

async function loadSkillCatalog<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (error instanceof SkillCatalogLimit) {
      const { message, expected } = error.error;
      throw new ProtocolError(-32603, message, expected);
    }
    throw new ProtocolError(-32603, "Skill resource catalog unavailable.");
  }
}

async function loadContext<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch {
    throw new ProtocolError(-32603, "Context resource catalog unavailable.");
  }
}

async function loadPrompt<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    throw new ProtocolError(-32603, "Prompt unavailable.");
  }
}

function registerPrompts(server: Server, provider: McpTransportPrompts): void {
  server.setRequestHandler(
    "prompts/list",
    { params: specTypeSchemas.PaginatedRequestParams },
    async ({ cursor }) => {
      if (cursor !== undefined && cursor !== "")
        throw new ProtocolError(-32602, "Unknown cursor.");
      return { ...PRIVATE_RESOURCE, prompts: [...(await provider.list())] };
    },
  );
  server.setRequestHandler(
    "prompts/get",
    { params: specTypeSchemas.GetPromptRequestParams },
    async ({ name, arguments: args }) => {
      const prompt = (await provider.list()).find(
        (entry) => entry.name === name,
      );
      if (prompt === undefined)
        throw new ProtocolError(-32602, "Unknown prompt.");
      const values: Readonly<Record<string, string>> = args ?? {};
      const missing = prompt.arguments.find(
        (argument) => argument.required && (values[argument.name] ?? "") === "",
      );
      if (missing !== undefined)
        throw new ProtocolError(-32602, `Missing argument ${missing.name}.`);
      const messages = await loadPrompt(() => provider.get(name, values));
      return {
        ...PRIVATE_RESOURCE,
        description: prompt.description,
        messages: [...messages],
      };
    },
  );
}

function registerResources(
  server: Server,
  skills: SkillResourceProvider | undefined,
  contextDocs: ContextResourceProvider | undefined,
): void {
  const catalog = async (): Promise<ReadonlyMap<string, SkillResourceFile>> =>
    skills === undefined
      ? new Map<string, SkillResourceFile>()
      : loadSkillCatalog(() => skills.catalog());
  server.setRequestHandler(
    "resources/list",
    { params: specTypeSchemas.PaginatedRequestParams },
    async ({ cursor }) => {
      if (cursor !== undefined && cursor !== "")
        throw new ProtocolError(-32602, "Unknown cursor.");
      const skillResources = [...(await catalog())].map(([uri, file]) => ({
        uri,
        name: file.path.split("/").at(-1)!,
        mimeType: resourceMimeType(file.path),
        size: file.bytes.byteLength,
      }));
      const contextResources =
        contextDocs === undefined
          ? []
          : (await loadContext(() => contextDocs.list())).map((entry) => ({
              uri: entry.uri,
              name: entry.name,
              mimeType: entry.mimeType,
            }));
      return {
        ...PRIVATE_RESOURCE,
        resources: [...skillResources, ...contextResources],
      };
    },
  );
  server.setRequestHandler(
    "resources/templates/list",
    { params: specTypeSchemas.PaginatedRequestParams },
    ({ cursor }) => {
      if (cursor !== undefined && cursor !== "")
        throw new ProtocolError(-32602, "Unknown cursor.");
      return {
        ...PRIVATE_RESOURCE,
        resourceTemplates:
          contextDocs === undefined
            ? []
            : [
                {
                  uriTemplate: CONTEXT_ORIENT_TEMPLATE,
                  name: "orient",
                  mimeType: "text/markdown",
                },
              ],
      };
    },
  );
  server.setRequestHandler(
    "resources/read",
    { params: specTypeSchemas.ReadResourceRequestParams },
    async ({ uri }) => {
      if (uri.startsWith("forge-context://") && contextDocs !== undefined) {
        const text = await loadContext(() => contextDocs.read(uri));
        if (text === undefined) throw new ResourceNotFoundError(uri);
        const contents = [{ uri, mimeType: "text/markdown", text }];
        return { ...PRIVATE_RESOURCE, contents };
      }
      const file = uri.startsWith("skill://")
        ? (await catalog()).get(uri)
        : undefined;
      if (file === undefined) throw new ResourceNotFoundError(uri);
      const mimeType = resourceMimeType(file.path);
      const text =
        mimeType === "text/markdown" ? resourceText(file.bytes) : undefined;
      const content =
        text === undefined
          ? { blob: Buffer.from(file.bytes).toString("base64") }
          : { text };
      const contents = [{ uri, mimeType, ...content }];
      return { ...PRIVATE_RESOURCE, contents };
    },
  );
}

function registerSkills(server: Server, provider: SkillResourceProvider): void {
  const manifests = (uri?: string) =>
    loadSkillCatalog(() => provider.manifests(uri));
  server.setRequestHandler(
    "skills/list",
    { params: specTypeSchemas.PaginatedRequestParams },
    async ({ cursor }) => {
      if (cursor !== undefined && cursor !== "")
        throw new ProtocolError(-32602, "Unknown cursor.");
      return { ...PRIVATE_RESOURCE, skills: [...(await manifests()).values()] };
    },
  );
  server.setRequestHandler(
    "skills/get",
    { params: specTypeSchemas.ReadResourceRequestParams },
    async ({ uri }) => {
      const skill = uri.startsWith("skill://")
        ? (await manifests(uri)).get(uri)
        : undefined;
      if (skill === undefined) throw new ResourceNotFoundError(uri);
      return { ...PRIVATE_RESOURCE, skill };
    },
  );
}

function limitOutput(transport: StdioServerTransport, output: Writable) {
  const deliver = transport.onmessage!;
  const close = transport.onclose!;
  const send = transport.send.bind(transport);
  type Message = Parameters<typeof deliver>[0];
  const queue: { message: Message; bytes: number }[] = [];
  let queued = 0;
  let scheduled = false;
  let waiting = 0;
  let stopped = false;
  let drain: ReturnType<typeof Promise.withResolvers<void>> | undefined;

  function pump() {
    scheduled = false;
    if (stopped || drain) return;
    const next = queue.shift();
    if (!next) return;
    queued -= next.bytes;
    scheduled = true;
    deliver(next.message);
    setImmediate(pump);
  }

  transport.onmessage = (message) => {
    if (stopped) return;
    if ("method" in message && message.method === "notifications/cancelled") {
      const id = message.params?.requestId;
      const index = queue.findIndex(
        ({ message: m }) => "id" in m && m.id === id,
      );
      if (index >= 0) {
        queued -= queue.splice(index, 1)[0]!.bytes;
        return;
      }
    }
    if (
      !("method" in message) ||
      !("id" in message) ||
      (drain && message.method === "ping")
    )
      return deliver(message);
    if (!scheduled && !drain && !queue.length) {
      scheduled = true;
      deliver(message);
      setImmediate(pump);
      return;
    }
    const bytes = Buffer.byteLength(JSON.stringify(message));
    queued += bytes;
    if (queued > 16 * 1024 * 1024) return void transport.close();
    queue.push({ message, bytes });
  };
  transport.send = async (message) => {
    if (drain) {
      if (++waiting > 1024) return transport.close();
      while (drain) await drain.promise;
      waiting--;
    }
    if (stopped) return;
    const sent = send(message);
    if (output.writableNeedDrain) {
      drain = Promise.withResolvers<void>();
      output.once("drain", resume);
    }
    return sent;
  };
  function resume() {
    drain?.resolve();
    drain = undefined;
    if (!scheduled && !stopped) queueMicrotask(pump);
  }
  transport.onclose = () => {
    stopped = true;
    queue.length = 0;
    output.off("drain", resume);
    if (drain) output.destroy();
    resume();
    close();
  };
  output.once("close", () => void transport.close());
}

/** SDK owns framing, negotiation, era-specific wire codecs and connection cleanup. */
export function createMcpTransport(
  bind?: (uri: string | undefined, reason: string) => void,
): McpTransportPort {
  return {
    open: (options) => {
      try {
        let activeToolCalls = 0;
        const callTool = async (
          name: string,
          args: unknown,
          signal: AbortSignal,
        ) => {
          signal.throwIfAborted();
          if (
            name === "catalog_list" ||
            name === "catalog_describe" ||
            name === "catalog_search"
          )
            return options.handlers.callTool(name, args, signal);
          if (activeToolCalls >= MCP_TOOL_CONCURRENCY_LIMIT) return MCP_BUSY;
          activeToolCalls++;
          try {
            return await options.handlers.callTool(name, args, signal);
          } finally {
            activeToolCalls--;
          }
        };
        const input = Readable.fromWeb(options.input);
        const output = Writable.fromWeb(options.output, {
          highWaterMark: 1024 * 1024,
        });
        const transport = new StdioServerTransport(input, output);
        const pending = new Map<string | number, () => Promise<void>>();
        const send = transport.send.bind(transport);
        transport.send = async (message) => {
          if (!("id" in message) || message.id == null || "method" in message)
            return send(message);
          const confirm = pending.get(message.id);
          pending.delete(message.id);
          await send(message);
          if (confirm && "result" in message) {
            await new Promise<void>((resolve, reject) =>
              output.write("", (err) => (err ? reject(err) : resolve())),
            );
            await confirm();
          }
        };
        output.once("error", () => {
          input.destroy();
          options.onOutputError?.();
        });
        const handle = serveStdio(
          ({ era }) => {
            const instructions = options.instructions?.();
            const server = new Server(
              { name: options.serverName, version: options.serverVersion },
              {
                capabilities: {
                  tools: {},
                  ...(options.skills !== undefined
                    ? SKILL_CAPABILITIES
                    : options.contextDocs === undefined
                      ? {}
                      : { resources: {} }),
                  ...(options.prompts === undefined ? {} : { prompts: {} }),
                },
                ...(instructions === undefined ? {} : { instructions }),
              },
            );
            let beforeList: (() => void) | undefined;
            if (bind) {
              if (era === "modern")
                bind(
                  undefined,
                  "Start Forge from the project folder for 2026-07-28.",
                );
              else {
                let requested = false;
                beforeList = () => {
                  if (requested || closed) return;
                  requested = true;
                  bind(
                    undefined,
                    "Client listed tools before initialization completed.",
                  );
                };
                const requestRoots = async () => {
                  if (requested || closed) return;
                  requested = true;
                  if (!server.getClientCapabilities()?.roots)
                    return bind(undefined, "Client has no roots capability.");
                  try {
                    const { roots } = await server.listRoots(
                      {},
                      { timeout: 2000 },
                    );
                    if (!closed)
                      bind(
                        roots.length === 1 ? roots[0]?.uri : undefined,
                        roots.length === 0
                          ? "Client returned no roots."
                          : roots.length > 1
                            ? "Client returned multiple roots."
                            : "Root must be a local file:// directory.",
                      );
                  } catch {
                    if (!closed)
                      bind(undefined, "roots/list failed or timed out.");
                  }
                };
                server.oninitialized = () => void requestRoots();
                server.setNotificationHandler(
                  "notifications/roots/list_changed",
                  () => {
                    process.stderr.write(
                      "Forge MCP: Roots changed. Restart the server to switch projects.\n",
                    );
                  },
                );
              }
            }
            if (
              options.skills !== undefined ||
              options.contextDocs !== undefined
            ) {
              registerResources(server, options.skills, options.contextDocs);
              if (options.skills !== undefined) {
                registerSkills(server, options.skills);
              }
            }
            if (options.prompts !== undefined)
              registerPrompts(server, options.prompts);
            server.setRequestHandler(
              "tools/list",
              { params: specTypeSchemas.PaginatedRequestParams },
              async ({ cursor }) => {
                if (cursor !== undefined && cursor !== "")
                  throw new ProtocolError(-32602, "Unknown cursor.");
                beforeList?.();
                return {
                  tools: (await options.handlers.listTools()).map((tool) => ({
                    ...tool,
                    inputSchema: mcpObjectInput(tool.inputSchema),
                  })),
                };
              },
            );
            server.setRequestHandler("tools/call", async (request, ctx) => {
              const result = await callTool(
                request.params.name,
                request.params.arguments ?? {},
                ctx.mcpReq.signal,
              );
              if (result === undefined)
                throw new ProtocolError(-32602, "Unknown tool.");
              const content = JSON.stringify(result);
              const confirm = options.takeConfirmation?.(result);
              if (confirm && !ctx.mcpReq.signal.aborted)
                pending.set(ctx.mcpReq.id, confirm);
              return {
                content: [{ type: "text", text: content }],
                structuredContent: { ...result },
                isError: !result.ok,
              };
            });
            return server;
          },
          { transport },
        );
        limitOutput(transport, output);
        let closed = false;
        return Promise.resolve({
          ok: true,
          handle: {
            ownership: "owned",
            value: {},
            close: async () => {
              if (!closed) {
                closed = true;
                await handle.close();
              }
            },
          },
        });
      } catch {
        return Promise.resolve({
          ok: false,
          unavailable: {
            kind: "unavailable",
            reason: "MCP stdio transport could not open.",
            remedy: "Check that the input and output streams are available.",
          },
        });
      }
    },
  };
}
