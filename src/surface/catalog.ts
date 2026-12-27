import type { McpCandidate } from "../contract/mcp.ts";
import type {
  ForgeError,
  InvocationRequest,
  ResultEnvelope,
  UpgradeHint,
  Caller,
  TemplateHint,
} from "../generated/types.ts";

/** Metadata only: discovery must never load an operation's executable code. */
export interface SurfaceCatalog {
  textLines?(
    op: McpCandidate,
    input: unknown,
    out: unknown,
  ): string[] | undefined;
  list(requestedOp?: string): readonly McpCandidate[];
  isForegroundOnly?(op: string): boolean;
  diagnose?(op: string): ForgeError | undefined;
  /** Throws the refusal for an operation, a dry run of it, or an input this project's authority will not serve, before any lookup for it. */
  admit?(
    blockId: string,
    declaredOp: string,
    dryRun: boolean | undefined,
    input: unknown,
  ): void | Promise<void>;
  upgradeHint?(op: string): UpgradeHint | undefined;
  templateHint?(
    op: string,
    caller: Caller,
    readOnly?: boolean,
  ): TemplateHint | undefined;
  disabledBlockHint?(noun: string): string | undefined;
  declaresOperation?(op: string): boolean;
  invoke(
    request: InvocationRequest,
    signal?: AbortSignal,
    options?: InvokeOptions,
  ): Promise<ResultEnvelope>;
}

export interface InvokeOptions {
  readonly cacheReplies?: boolean;
}

export const emptyCatalog: SurfaceCatalog = {
  list: () => [],
  invoke: () =>
    Promise.resolve({
      ok: false,
      status: "FAIL",
      error: {
        code: "UNKNOWN_COMMAND",
        message: "No operation is registered.",
        retry: "never",
      },
      warnings: [],
    }),
};
