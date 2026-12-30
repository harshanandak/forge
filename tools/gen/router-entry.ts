import { resolveRouteChain } from "../../src/blocks/routing/resolve-route.ts";
import type { routingSource } from "../../src/assembly/agent-config/commands.ts";
declare function fail(
  code: string,
  message: string,
  details?: { repair: string },
): never;
type Request = {
  input: {
    role: string;
    project?: string;
    size?: "normal" | "hard" | "small";
    explicit?: string[];
  };
  services: { routing: { read(): Promise<ReturnType<typeof routingSource>> } };
};
async function get({ input, services }: Request) {
  const source = await services.routing.read();
  const unavailable =
    "A trusted, applied policy with an eligible route is required.";
  if (source === "untrusted") fail("INPUT_CONFLICT", unavailable);
  if (
    source === "invalid-project" ||
    (input.project !== undefined && input.project !== source.scope.project)
  )
    fail(
      "INPUT_INVALID",
      "Pass --project with the exact name of a project in the trusted routing scope.",
      {
        repair:
          "For another project use forge setup route --role <role> --project <name>.",
      },
    );
  const result = resolveRouteChain(
    source.policy,
    source.scope,
    input.role,
    Date.now(),
    { ...input, ...(source.quota ? { quota: source.quota } : {}) },
  );
  if (!result.ok) {
    if (result.code === "UNKNOWN_ROLE")
      fail("INPUT_INVALID", "Unknown routing role.");
    if (result.code === "QUOTA_EXHAUSTED")
      fail(
        "INPUT_CONFLICT",
        `Every eligible route is quota-exhausted${result.retryAt === undefined ? "" : `; retry at ${result.retryAt}`}.`,
      );
    fail("INPUT_CONFLICT", unavailable);
  }
  return {
    primary: result.primary,
    fallbacks: result.fallbacks,
    quota: {
      ...result.quota,
      ...(source.warning ? { warning: source.warning } : {}),
    },
  };
}
module.exports = { "routing.get": get };
