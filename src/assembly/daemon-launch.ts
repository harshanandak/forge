import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { createProcessHandoff } from "../adapters/process/handoff.ts";
import type { ProcessHandoffPort } from "../ports/process-handoff.ts";

export function daemonEntrypoint(): string {
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  return fileURLToPath(
    new URL(`../../bin/forge-daemon.${extension}`, import.meta.url),
  );
}

export async function launchDaemon(
  env: Readonly<Record<string, string | undefined>>,
  handoff: ProcessHandoffPort = createProcessHandoff(),
): Promise<boolean> {
  const childEnv: Record<string, string> = {};
  for (const [name, value] of Object.entries(env))
    if (value !== undefined) childEnv[name] = value;
  try {
    await handoff.start(
      { kind: "resolved", path: process.execPath },
      [daemonEntrypoint()],
      { cwd: homedir(), env: childEnv },
    );
    return true;
  } catch {
    return false;
  }
}
