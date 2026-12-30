import { boundWarnings } from "../contract/warnings.ts";
import { renamedOperation, type McpCandidate } from "../contract/mcp.ts";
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
  settingsCheck?(): () => boolean;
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

export function formerTarget(
  entries: readonly McpCandidate[],
  name: string | undefined,
): McpCandidate | undefined {
  if (!name) return undefined;
  return entries.find((entry) =>
    entry.declaration.formerly?.some(
      (former) => renamedOperation(former, entry.rename) === name,
    ),
  );
}

export function warnFormer(
  result: ResultEnvelope,
  target?: McpCandidate,
  name: string | undefined = target?.op,
): ResultEnvelope {
  if (!target) return result;
  return {
    ...result,
    warnings: boundWarnings([
      {
        code: "OPERATION_DEPRECATED",
        message: `This name is deprecated. Use ${name}.`,
      },
      ...result.warnings,
    ]),
  };
}

export interface InvokeOptions {
  readonly cacheReplies?: boolean;
  readonly boundLaneRead?: boolean;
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

export function listedCatalog(
  source: SurfaceCatalog,
  entries: readonly McpCandidate[],
): Required<SurfaceCatalog> {
  return {
    settingsCheck: () => source.settingsCheck?.() ?? (() => true),
    list: () => entries,
    invoke: source.invoke.bind(source),
    admit: (...args) => source.admit?.(...args),
    diagnose: (op) => source.diagnose?.(op),
    disabledBlockHint: (noun) => source.disabledBlockHint?.(noun),
    declaresOperation: (op) => source.declaresOperation?.(op) ?? false,
    upgradeHint: (op) => source.upgradeHint?.(op),
    templateHint: (...args) => source.templateHint?.(...args),
    textLines: (...args) => source.textLines?.(...args),
    isForegroundOnly: (op) =>
      source.isForegroundOnly?.(op) ??
      entries.some(
        (entry) => entry.op === op && entry.declaration.foregroundOnly,
      ),
  };
}
