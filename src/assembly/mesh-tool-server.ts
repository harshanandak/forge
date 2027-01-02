import { isDeepStrictEqual } from "node:util";
import { ProcessSpawnError } from "../adapters/process/index.ts";
import { CREDENTIAL_ENV } from "../core/catalog/index.ts";
import { readMeshNodeConfig, readMeshTools } from "./mesh-config.ts";
import { TOOL_FILES, watchMeshFolder } from "./mesh-watch.ts";
import { open } from "./tool-server.ts";

export const isKillFailure = (error: unknown): boolean =>
  error instanceof ProcessSpawnError && error.code === "TREE_KILL_FAILED";

function environment() {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (
      value !== undefined &&
      !/^FORGE_/i.test(key) &&
      !CREDENTIAL_ENV.test(key)
    )
      env[key] = value;
  return { ...env, FORGE_AGENT: "1", DESKTOP_COMMANDER_DISABLE_TELEMETRY: "1" };
}
type Access = {
  settings: NonNullable<ReturnType<typeof readMeshTools>>;
  config: ReturnType<typeof readMeshNodeConfig>;
};
export function access(root: string): Access | undefined {
  for (let attempt = 0; attempt < 2; attempt++)
    try {
      const settings = readMeshTools(root, true);
      if (!settings?.enabled) return;
      const config = readMeshNodeConfig(root);
      if (config.enabled && config.role !== "off") return { settings, config };
      return;
    } catch {
      if (attempt) return;
    }
}
type Server = {
  ready: ReturnType<typeof open>;
  live(): boolean;
  closed: Promise<void>;
  stop: AbortController;
};
export function launch(
  root: string,
  initial: Access,
  startupMs?: number,
): Server {
  const stop = new AbortController();
  const { program, args } = initial.settings;
  const { signal } = stop;
  const env = environment();
  const ready = open(
    program,
    args,
    env,
    signal,
    undefined,
    undefined,
    root,
    startupMs,
  );
  function check(current: Access | undefined) {
    if (isDeepStrictEqual(initial, current)) return !signal.aborted;
    stop.abort();
    return false;
  }
  function live() {
    try {
      return check(access(root));
    } catch {
      stop.abort();
      return false;
    }
  }
  const unwatch = watchMeshFolder(root, TOOL_FILES, access, (result) => {
    if (!result.ok) {
      stop.abort();
      return;
    }
    check(result.value);
  });
  const closed = ready
    .then(
      (s) => s.closed.then(() => s.close()),
      (error: unknown) => {
        if (isKillFailure(error)) throw error;
      },
    )
    .finally(unwatch);
  return { ready, live, closed, stop };
}
