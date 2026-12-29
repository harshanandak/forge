// The MCP protocol transport. It frames and negotiates; every tool and result comes from the catalog
// through these handlers, so the transport holds no domain logic.
import type { McpTool, ResultEnvelope } from "../generated/types.ts";
import type { ContextResourceProvider } from "./context-resources.ts";
import type { LifetimeProvider } from "./lifetime.ts";
import type { SkillResourceProvider } from "./skill-resources.ts";

export interface McpHandlers {
  listTools(): readonly McpTool[];
  /** undefined for an unknown tool, which the transport reports as a protocol error. */
  callTool(
    name: string,
    args: unknown,
    signal?: AbortSignal,
  ): Promise<ResultEnvelope | undefined>;
}

type ListedTool = Omit<McpTool, "title"> & Partial<Pick<McpTool, "title">>;

export interface McpTransportHandlers extends Omit<McpHandlers, "listTools"> {
  listTools(): readonly ListedTool[] | Promise<readonly ListedTool[]>;
}

export interface McpPromptArgument {
  readonly name: string;
  readonly description: string;
  readonly required: boolean;
}

export interface McpPrompt {
  readonly name: string;
  readonly description: string;
  readonly arguments: readonly McpPromptArgument[];
}

export type McpPromptContent =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "resource";
      readonly resource: {
        readonly uri: string;
        readonly mimeType: string;
        readonly text: string;
      };
    };

export interface McpPromptMessage {
  readonly role: "user";
  readonly content: McpPromptContent;
}

export interface McpPromptProvider {
  list(): readonly McpPrompt[];
  get(
    name: string,
    args: Readonly<Record<string, string>>,
  ): Promise<readonly McpPromptMessage[]>;
}

export interface McpTransportPrompts extends Omit<McpPromptProvider, "list"> {
  list(): readonly McpPrompt[] | Promise<readonly McpPrompt[]>;
}

export interface McpServeOptions {
  readonly handlers: McpTransportHandlers;
  readonly takeConfirmation?: (
    result: ResultEnvelope,
  ) => (() => Promise<void>) | undefined;
  readonly instructions?: () => string;
  readonly skills?: SkillResourceProvider;
  readonly contextDocs?: ContextResourceProvider;
  readonly prompts?: McpTransportPrompts;
  readonly serverName: string;
  readonly serverVersion: string;
  readonly input: ReadableStream<Uint8Array>;
  readonly output: WritableStream<Uint8Array>;
  readonly onOutputError?: () => void;
}

export type McpTransportPort = LifetimeProvider<
  Record<string, never>,
  McpServeOptions
>;
