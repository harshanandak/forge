import type { AgentIdentity } from "../../src/ports/agent-identity.ts";
import { sha256 } from "./tokens.ts";

const ADMIN_ACTIONS = [
  "unknown",
  "devices",
  "revoke",
  "status",
  "dump",
  "export",
  "restore",
  "upgrade",
  "invites",
  "members",
  "invites/revoke",
  "members/revoke",
  "provision",
  "hold",
  "routing/refresh",
] as const;

const LEASE_ACTIONS = ["claim", "renew", "release", "holder", "sync"] as const;

const ALLOWLISTED_ACTIONS: Readonly<
  Record<"mcp" | "admin" | "web", ReadonlySet<string>>
> = {
  mcp: new Set([
    "unknown",
    "list_projects",
    "issue_list",
    "issue_show",
    "issue_orient",
    "issue_create",
    "issue_update",
    "issue_close",
    "issue_comment",
    "issue_claim",
    "orient_and_claim",
    "issue_release",
    "memory_add",
    "memory_propose-forget",
    "memory_list",
    "memory_search",
    "memory_show",
    "decision_propose",
    "decision_list",
    "decision_show",
    "block_register",
    "block_list",
    "block_show",
    "head_write",
    "submit_feedback",
    "catalog_search",
    "catalog_describe",
    "catalog_call",
  ]),
  admin: new Set(ADMIN_ACTIONS),
  web: new Set([
    ...ADMIN_ACTIONS,
    ...LEASE_ACTIONS,
    "oauth-grant",
    "device.approve",
    "device.deny",
    "device-login",
    "invite",
    "login",
    "promotion",
    "report-login",
  ]),
};

export async function writeAgentAudit(
  source: "mcp" | "admin" | "web",
  action: string,
  decision: "allowed" | "denied",
  agent: AgentIdentity,
): Promise<void> {
  const known = ALLOWLISTED_ACTIONS[source].has(action);
  const [agentHash, taskHash, actionHash] = await Promise.all([
    sha256(agent.id),
    agent.taskId === undefined ? Promise.resolve(null) : sha256(agent.taskId),
    known ? Promise.resolve(undefined) : sha256(action),
  ]);
  console.log(
    JSON.stringify({
      audit: "agent-session",
      source,
      action: known ? action : "custom",
      ...(actionHash === undefined ? {} : { actionHash }),
      decision,
      agentHash,
      taskHash,
      at: new Date().toISOString(),
    }),
  );
}
