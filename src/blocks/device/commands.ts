import type { McpCandidate } from "../../contract/mcp.ts";

function command(verb: string, summary: string, arg?: string): McpCandidate {
  const op = "device." + verb;
  const args = arg ? [arg] : [];
  return {
    op,
    declaredOp: op,
    blockId: "forge/device",
    builtin: true,
    admitted: true,
    docs: { title: summary, summary },
    declaration: {
      args,
      input: verb + ".input.json",
      output: verb + ".output.json",
      foregroundOnly: true,
      context: "device",
      effects: ["device:write"],
      idempotent: false,
      callers: ["human"],
      stability: "experimental",
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: args,
      properties: arg ? { [arg]: { type: "string" } } : {},
    },
    outputSchema: { type: "object" },
  };
}
export const deviceCommands: readonly McpCandidate[] = [
  command("choose", "Choose a Linux folder for 24 hours", "path"),
  command("forget", "Remove the chosen folder grant"),
  command("list", "List direct files in the chosen folder"),
  command("read", "Read UTF-8 text. Files over 64 KiB are refused", "name"),
];
