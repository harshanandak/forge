import type { RoutingPolicy } from "./routing-policy.ts";

export type RouteTarget = Extract<
  RoutingPolicy,
  { available: true }
>["targets"][string];

export function routeOptions({
  provider,
  options = {},
}: RouteTarget): RouteTarget["options"] {
  if (provider === "codex" && options.serviceTier === "priority") {
    const { reasoningEffort, serviceTier } = options;
    return reasoningEffort ? { reasoningEffort, serviceTier } : undefined;
  }
  return { ...options };
}
