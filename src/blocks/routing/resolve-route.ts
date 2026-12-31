import { paceChain } from "./quota-pace.ts";
import { routeOptions, type RouteTarget } from "./route-options.ts";
import { activeTemporary, type RoutingPolicy } from "./routing-policy.ts";

import type {
  Identity,
  VerifiedScope,
  RouteContext,
  RouteResult,
} from "../../contract/routing.ts";
export type {
  VerifiedScope,
  RouteContext,
  QuotaDiagnostics,
  RouteResult,
} from "../../contract/routing.ts";
export function matches(
  scope: VerifiedScope,
  filter: Partial<Identity> = {},
): boolean {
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

import type { Choice, Chain } from "../../contract/routing.ts";
type Row = Choice & { readonly pool?: string };
export function eligibleChain(
  policy: Extract<RoutingPolicy, { available: true }>,
  scope: VerifiedScope,
  first: string,
  chain?: readonly string[],
): string[] {
  const ids: string[] = [];
  const pending = chain?.toReversed() ?? [first];
  const seen = new Set<string>();
  while (pending.length) {
    const id = pending.pop();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const target = policy.targets[id];
    if (!target) continue;
    if (eligible(scope, id, target)) ids.push(id);
    for (const next of (target.fallbacks ?? []).toReversed())
      pending.push(next);
  }
  return ids;
}

export function resolveRoute(
  policy: RoutingPolicy,
  scope: VerifiedScope,
  role: string,
  now: number,
  context?: RouteContext,
): RouteResult {
  const result = resolveRouteChain(policy, scope, role, now, context);
  return result.ok ? { ok: true, ...result.primary } : result;
}

export function resolveRouteChain(
  policy: RoutingPolicy,
  scope: VerifiedScope,
  role: string,
  now: number,
  context?: RouteContext,
): Chain {
  const choices: Row[] = [];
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

  const explicit = new Set(context?.explicit ?? []);
  for (const id of eligibleChain(
    policy,
    scope,
    selected.target,
    selected.chain,
  )) {
    const target = policy.targets[id]!;
    if (target.explicitOnly !== true || explicit.has(id)) {
      const options = routeOptions(target);
      if (options)
        choices.push({
          provider: target.provider,
          model: target.model,
          ...(target.account === undefined ? {} : { account: target.account }),
          options,
          ...(target.pool === undefined ? {} : { pool: target.pool }),
        });
    }
  }
  if (context === undefined) {
    const [primary, ...fallbacks] = choices.map(
      ({ pool: _pool, ...choice }): Choice => choice,
    );
    return primary
      ? { ok: true, primary, fallbacks }
      : { ok: false, code: "NO_ELIGIBLE_TARGET" };
  }
  const size = context.size ?? "normal";
  const paced = paceChain(choices, context.quota, { size, now });
  const [first, ...rest] = paced.chain.map(
    ({ pool: _pool, ...choice }): Choice => choice,
  );
  if (first === undefined)
    return choices.length === 0
      ? { ok: false, code: "NO_ELIGIBLE_TARGET" }
      : {
          ok: false,
          code: "QUOTA_EXHAUSTED",
          ...(paced.retryAt === undefined ? {} : { retryAt: paced.retryAt }),
        };
  return {
    ok: true,
    primary: first,
    fallbacks: rest,
    quota: {
      size,
      candidates: paced.candidates,
      chosenWithoutUsage:
        paced.candidates[choices.indexOf(paced.chain[0]!)]!.state === "unknown",
      ...(context.quota === undefined
        ? {}
        : { snapshotAt: context.quota.observedAt }),
    },
  };
}
