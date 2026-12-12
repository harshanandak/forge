export interface AgentIdentity {
  readonly id: string;
  readonly taskId?: string;
}

export type AgentClaim =
  | { readonly kind: "none" }
  | { readonly kind: "invalid" }
  | { readonly kind: "agent"; readonly agent: AgentIdentity };

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function validAgentIdentity(value: unknown): value is AgentIdentity {
  return (
    object(value) &&
    Reflect.ownKeys(value).every((key) => key === "id" || key === "taskId") &&
    Object.hasOwn(value, "id") &&
    typeof value.id === "string" &&
    value.id !== "" &&
    (!Object.hasOwn(value, "taskId") || typeof value.taskId === "string")
  );
}

const taskId = (value: Record<string, unknown>, key: string) =>
  typeof value[key] === "string" ? { taskId: value[key] } : {};

const malformed = (value: Record<string, unknown>, key: string): boolean =>
  key in value && (typeof value[key] !== "string" || value[key] === "");

export function agentClaimOf(claims: unknown): AgentClaim {
  if (!object(claims)) return { kind: "none" };
  if ("agt" in claims) {
    const marker = claims.agt;
    if (!object(marker) || typeof marker.id !== "string" || marker.id === "")
      return { kind: "invalid" };
    if (malformed(marker, "tsk") || malformed(marker, "reg"))
      return { kind: "invalid" };
    return {
      kind: "agent",
      agent: { id: marker.id, ...taskId(marker, "tsk") },
    };
  }
  for (const key of ["act", "actor"] as const) {
    const actor = claims[key];
    if (
      object(actor) &&
      typeof actor.sub === "string" &&
      actor.sub.startsWith("agt_")
    ) {
      if (malformed(actor, "task_id")) return { kind: "invalid" };
      return {
        kind: "agent",
        agent: { id: actor.sub, ...taskId(actor, "task_id") },
      };
    }
  }
  return { kind: "none" };
}
