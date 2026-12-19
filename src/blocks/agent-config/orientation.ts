import { resolveHookTargets } from "./hook-targets.ts";

type Args = Record<string, unknown>;
export interface HookInput {
  session_id?: string;
  conversationId?: string;
  cwd?: string;
  tool_name?: string;
  tool_input?: Args | string;
  toolCall?: { name: string; args?: Args | string };
}

export function orientationDecision(
  input: HookInput,
  cwd: string,
  oriented: (path: string) => boolean,
): object {
  const name = input.tool_name ?? input.toolCall?.name;
  if (!name) return { decision: "deny", message: "Missing tool name." };
  const { targets, unresolved } = resolveHookTargets(
    name,
    input.tool_input ?? input.toolCall?.args ?? {},
    input.cwd ?? cwd,
  );
  if (unresolved)
    return {
      decision: "deny",
      message: "Cannot resolve write destination. Use an explicit file path.",
    };
  if (!targets.every(oriented))
    return {
      decision: "deny",
      message:
        "Run forge --hook hook.session-start with this session's JSON in the destination project, then retry.",
    };
  return { decision: "allow", message: "" };
}
