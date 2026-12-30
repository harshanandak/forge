export interface McpToolAnnotations {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
}

export const READ_ONLY_TOOL_ANNOTATIONS: McpToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
};
export const ADDITIVE_WRITE_TOOL_ANNOTATIONS: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
};
export const IDEMPOTENT_WRITE_TOOL_ANNOTATIONS: McpToolAnnotations = {
  ...ADDITIVE_WRITE_TOOL_ANNOTATIONS,
  idempotentHint: true,
};
export const UNKNOWN_WRITE_TOOL_ANNOTATIONS: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
};

export interface McpTool {
  readonly op: string;
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations: McpToolAnnotations;
}
