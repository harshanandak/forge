import type { AgentIdentity } from "../../src/ports/agent-identity.ts";
import { sha256 } from "./tokens.ts";

export async function writeAgentAudit(
  source: "mcp" | "admin" | "web",
  action: string,
  decision: "allowed" | "denied",
  agent: AgentIdentity,
): Promise<void> {
  const [agentHash, taskHash] = await Promise.all([
    sha256(agent.id),
    agent.taskId === undefined ? Promise.resolve(null) : sha256(agent.taskId),
  ]);
  console.log(
    JSON.stringify({
      audit: "agent-session",
      source,
      action,
      decision,
      agentHash,
      taskHash,
      at: new Date().toISOString(),
    }),
  );
}
