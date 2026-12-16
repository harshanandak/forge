import type { McpTool } from "./mcp-read.ts";
import { fail } from "./issue-read.ts";

const EXPLICIT_LEASE_OPS: ReadonlySet<string> = new Set([
  "issue.close",
  "issue.release",
]);

const LEASE_GENERATION_PROPERTY = {
  type: "integer",
  minimum: 1,
  description: "The generation your issue_claim returned.",
} as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function withLeaseGeneration(tool: McpTool): McpTool {
  if (!EXPLICIT_LEASE_OPS.has(tool.op)) return tool;
  const { properties, required } = tool.inputSchema;
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...(isRecord(properties) ? properties : {}),
        leaseGeneration: LEASE_GENERATION_PROPERTY,
      },
      required: [
        ...(Array.isArray(required) ? (required as unknown[]) : []),
        "leaseGeneration",
      ],
    },
  };
}

export function splitLeaseGeneration(
  op: string,
  input: unknown,
): { readonly input: unknown; readonly context: Record<string, unknown> } {
  if (
    !EXPLICIT_LEASE_OPS.has(op) ||
    !isRecord(input) ||
    !("leaseGeneration" in input)
  )
    return { input, context: {} };
  const { leaseGeneration, ...rest } = input;
  return { input: rest, context: { leaseGeneration } };
}

export function requireLeaseGeneration(op: string, context: unknown): void {
  if (!EXPLICIT_LEASE_OPS.has(op)) return;
  const given = isRecord(context) ? context.leaseGeneration : undefined;
  if (typeof given === "number" && Number.isSafeInteger(given) && given >= 1)
    return;
  throw fail(
    "CONTEXT_MISSING",
    `${op} needs leaseGeneration, the generation your issue_claim returned; if you lost it, use issue_show to confirm the claim is still yours`,
  );
}
