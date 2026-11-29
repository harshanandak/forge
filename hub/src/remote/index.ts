import { HOOK_PATHS } from "../contract/hooks.ts";
import type {
  CreateDoorbell,
  CreateRemoteHandler,
  RemoteDeps,
  RunAdminCommand,
} from "../contract/runtime.ts";
import { adminWith } from "./admin.ts";
import { authentication, type CompareDigest } from "./auth.ts";
import { hookResponse, internalFailure, refusal } from "./responses.ts";

function notBuilt(): never {
  throw new Error("not_built");
}

export const createDoorbell: CreateDoorbell = notBuilt;
export { hashSecret } from "./auth.ts";
export const runAdminCommand: RunAdminCommand = (argv, deps) =>
  argv[0] === "inbox" || argv[0] === "send"
    ? notBuilt()
    : adminWith(argv, deps);

type HookHandler = ReturnType<typeof import("./hook-routes.ts").hookHandler>;

export const createRemoteHandler: CreateRemoteHandler = (deps) =>
  remoteWith(deps, {});

export function remoteWith(
  deps: RemoteDeps,
  services: { compare?: CompareDigest },
) {
  const { config, core, log } = deps;
  const routes = Object.keys(HOOK_PATHS) as Array<keyof typeof HOOK_PATHS>;
  const auth = authentication(core, services.compare);
  let hooks: Promise<HookHandler> | undefined;
  let shutdown: Promise<void> | undefined;
  const stopped = (signal: AbortSignal) =>
    shutdown !== undefined || signal.aborted;
  return {
    async handle(request: Request) {
      const path = new URL(request.url).pathname;
      const route = routes.find((name) => HOOK_PATHS[name] === path);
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
      return (shutdown ??= Promise.resolve());
    },
  };
}
