import type { OperationDeclaration } from "../generated/types.ts";
import type { McpTool } from "./mcp-annotations.ts";

export interface HostedAction {
  readonly validate: (...args: never[]) => unknown;
  readonly id: (...args: never[]) => string | undefined;
  readonly effect: (...args: never[]) => {
    events: unknown[];
    writes: unknown[];
    result: unknown;
  };
  readonly event: (...args: never[]) => unknown;
  readonly outcomeValid: (value: unknown) => boolean;
}

export interface HostedRecordFamily {
  readonly operations: Readonly<Record<string, OperationDeclaration>>;
  readonly commands: readonly string[];
  readonly tools: readonly McpTool[];
  readonly slotValid: (key: string, value: unknown) => boolean;
  readonly actions: Readonly<Record<string, HostedAction>>;
}

export function defineHostedFamily<T extends HostedRecordFamily>(family: T): T {
  return family;
}
