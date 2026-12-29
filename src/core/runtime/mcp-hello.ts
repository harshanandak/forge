import { version } from "../../version.ts";

export const MCP_VERSIONS: readonly string[] =
  "2025-11-25 2025-06-18 2025-03-26 2024-11-05".split(" ");
export const hello: Readonly<Record<string, unknown>> = {
  protocolVersion: MCP_VERSIONS[0],
  capabilities: {},
  clientInfo: { name: "forge", version },
};
