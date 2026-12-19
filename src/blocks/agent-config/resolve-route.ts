import { routeOptions, type RouteTarget } from "./route-options.ts";
import { activeTemporary, type RoutingPolicy } from "./routing-policy.ts";

type Identity = { user: string; zoneOrOrg: string; project: string };
type Restrictions = {
  readonly deniedProviders?: readonly RouteTarget["provider"][];
  readonly deniedTargets?: readonly string[];
};
export type VerifiedScope = Readonly<Identity> & {
  readonly placements: Readonly<
    Record<
      string,
      Pick<RouteTarget, "provider" | "model"> & { zoneOrOrg: string }
    >
  >;
  readonly restrictions: Readonly<Record<keyof Identity, Restrictions>>;
};

export type RouteResult =
  | {
      ok: false;
      code:
        | "POLICY_UNAVAILABLE"
        | "UNKNOWN_ROLE"
        | "SCOPE_MISMATCH"
        | "NO_ELIGIBLE_TARGET";
    }
  | {
      ok: true;
      provider: RouteTarget["provider"];
      model: string;
      options: Readonly<Record<string, string>>;
    };

function matches(scope: VerifiedScope, filter: Partial<Identity> = {}) {
  return (
    (filter.user === undefined || filter.user === scope.user) &&
    (filter.zoneOrOrg === undefined || filter.zoneOrOrg === scope.zoneOrOrg) &&
    (filter.project === undefined || filter.project === scope.project)
  );
}

function specificity(filter: Partial<Identity> = {}) {
  if (filter.project) return 3;
  if (filter.zoneOrOrg) return 2;
  return filter.user ? 1 : 0;
}

function eligible(scope: VerifiedScope, id: string, target: RouteTarget) {
  if (!Object.hasOwn(scope.placements, id)) return false;
  const placement = scope.placements[id];
  if (
    !placement ||
    placement.zoneOrOrg !== scope.zoneOrOrg ||
    placement.provider !== target.provider ||
    placement.model !== target.model
  )
    return false;
  return !Object.values(scope.restrictions).some(
    (rule) =>
      rule.deniedProviders?.includes(target.provider) ||
      rule.deniedTargets?.includes(id),
  );
}

type Choice = Omit<Extract<RouteResult, { ok: true }>, "ok">;
type Chain =
  | Extract<RouteResult, { ok: false }>
  | { ok: true; primary: Choice; fallbacks: Choice[] };

export function resolveRoute(
  policy: RoutingPolicy,
  scope: VerifiedScope,
  role: string,
  now: number,
): RouteResult {
  const result = resolveRouteChain(policy, scope, role, now);
  return result.ok ? { ok: true, ...result.primary } : result;
}

export function resolveRouteChain(
  policy: RoutingPolicy,
  scope: VerifiedScope,
  role: string,
  now: number,
): Chain {
  const choices: Choice[] = [];
  if (!policy.available) return { ok: false, code: "POLICY_UNAVAILABLE" };
  const binding = policy.roles[role];
  if (!Object.hasOwn(policy.roles, role) || !binding)
    return { ok: false, code: "UNKNOWN_ROLE" };
  if (!matches(scope, binding.scope))
    return { ok: false, code: "SCOPE_MISMATCH" };

  let selected = binding;
  for (const entry of activeTemporary(policy, now)) {
    if (
      entry.role === role &&
      matches(scope, entry.scope) &&
      specificity(entry.scope) >= specificity(selected.scope)
    )
      selected = entry;
  }

  const pending = [selected.target];
  const seen = new Set<string>();
  while (pending.length) {
    const id = pending.pop();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const target = policy.targets[id];
    if (!target) continue;
    if (eligible(scope, id, target)) {
      const options = routeOptions(target);
      if (options)
        choices.push({
          provider: target.provider,
          model: target.model,
          options,
        });
    }
    for (const next of (target.fallbacks ?? []).toReversed())
      pending.push(next);
  }
  const [primary, ...fallbacks] = choices;
  return primary
    ? { ok: true, primary, fallbacks }
    : { ok: false, code: "NO_ELIGIBLE_TARGET" };
}
