import type { createMcpHandler } from "@modelcontextprotocol/server";
import { MCP_PATH } from "../contract/mcp.ts";
import { HOOK_PATHS } from "../contract/hooks.ts";
import type {
  CreateRemoteHandler,
  RemoteDeps,
  RunAdminCommand,
} from "../contract/runtime.ts";
import { adminWith, usage } from "./admin.ts";
import { authentication, type CompareDigest } from "./auth.ts";
import {
  createDoorbell,
  doorbellWith,
  type DoorbellServices,
} from "./doorbell.ts";
import { messages } from "./message-cli.ts";
import { hookResponse, internalFailure, refusal } from "./responses.ts";

export { createDoorbell, doorbellWith };
export type { DoorbellServices };

export { hashSecret } from "./auth.ts";
export const runAdminCommand: RunAdminCommand = async (argv, deps) => {
  const [command, ...args] = argv;
  if (command !== "inbox" && command !== "send") return adminWith(argv, deps);
  try {
    return await messages(command, args, deps);
  } catch {
    return usage();
  }
};

type HookHandler = ReturnType<typeof import("./hook-routes.ts").hookHandler>;

export const createRemoteHandler: CreateRemoteHandler = (deps) =>
  remoteWith(deps, {});

export function remoteWith(
  deps: RemoteDeps,
  services: { compare?: CompareDigest; makeMcp?: typeof createMcpHandler },
) {
  const { config, core, log } = deps;
  const routes = Object.keys(HOOK_PATHS) as Array<keyof typeof HOOK_PATHS>;
  const auth = authentication(core, services.compare);
  const stop = new AbortController();
  let mcp:
    Promise<ReturnType<typeof import("./mcp.ts").mcpHandler>> | undefined;
  let hooks: Promise<HookHandler> | undefined;
  let shutdown: Promise<void> | undefined;
  const stopped = (signal: AbortSignal) =>
    stop.signal.aborted || signal.aborted;
  return {
    async handle(request: Request) {
      const path = new URL(request.url).pathname;
      const route = routes.find((name) => HOOK_PATHS[name] === path);
      if (path === MCP_PATH) {
        const origin = request.headers.get("origin");
        if (origin !== null && !config.allowedOrigins.includes(origin))
          return refusal(403, "REQUEST_NOT_ALLOWED");
        if (stopped(request.signal)) return refusal(503);
        if (!config.mcp.enabled) return refusal(404);
        try {
          const caller = auth.person(request);
          if (!caller) return refusal(401, "UNAUTHENTICATED");
          if (request.method !== "POST") return refusal(405);
          mcp ??= import("./mcp.ts").then(({ mcpHandler }) =>
            mcpHandler(deps, stop.signal, auth, services.makeMcp),
          );
          return await (await mcp).fetch(request, caller);
        } catch {
          return internalFailure(log);
        }
      }
      if (route === undefined) return refusal(404);
      const op = `hub.hook-${route}` as const;
      const origin = request.headers.get("origin");
      if (origin !== null && !config.allowedOrigins.includes(origin))
        return refusal(403, "REQUEST_NOT_ALLOWED", op);
      if (stopped(request.signal)) return refusal(503, "INPUT_INVALID", op);
      if (!config.hooks.enabled) return refusal(503, "BLOCK_DISABLED", op);
      try {
        const host = auth.host(request);
        if (!host) return refusal(401, "UNAUTHENTICATED", op);
        hooks ??= import("./hook-routes.ts").then(({ hookHandler }) =>
          hookHandler(deps, stopped),
        );
        return await (
          await hooks
        )(route, request, host);
      } catch {
        return hookResponse(internalFailure(log, op));
      }
    },
    close() {
      if (!shutdown) {
        shutdown =
          mcp?.then(
            (handler) => handler.close(),
            () => undefined,
          ) ?? Promise.resolve();
        stop.abort();
      }
      return shutdown;
    },
  };
}
