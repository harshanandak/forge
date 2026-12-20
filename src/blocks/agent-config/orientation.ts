import {
  isSessionStartHook,
  resolveHookTargets,
  resolveHookWorkdir,
  shellCommand,
} from "./hook-targets.ts";

type Args = Record<string, unknown>;
const sessionStartMessage =
  "Run forge --hook hook.session-start with this session's JSON in the destination project, then retry.";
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
  const toolInput = input.tool_input ?? input.toolCall?.args ?? {};
  const workdir = input.cwd ?? cwd;
  const { targets, unresolved, mayWrite } = resolveHookTargets(
    name,
    toolInput,
    workdir,
  );
  const command = shellCommand(name, toolInput);
  if (command && isSessionStartHook(command))
    return { decision: "allow", message: "" };
  if (unresolved)
    return {
      decision: "deny",
      message: "Cannot resolve write destination. Use an explicit file path.",
    };
  if (!targets.every(oriented))
    return {
      decision: "deny",
      message: sessionStartMessage,
    };
  if (mayWrite) {
    const dir = resolveHookWorkdir(toolInput, workdir);
    if (!dir || !oriented(dir))
      return {
        decision: "deny",
        message: sessionStartMessage,
      };
  }
  return { decision: "allow", message: "" };
}
