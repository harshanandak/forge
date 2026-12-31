export {
  poolKeyFor,
  parseQuotaSnapshot,
  type SnapshotParse,
} from "./quota-pace.ts";
export { selectRoutingScope } from "./routing-scope.ts";
import type { selectRoutingScope } from "./routing-scope.ts";
import type { RoutingPolicy } from "./routing-policy.ts";
import { eligibleChain, matches } from "./resolve-route.ts";
export { resolveRouteChain } from "./resolve-route.ts";

import type { CheckedRouting } from "../../contract/routing.ts";
export type { CheckedRouting } from "../../contract/routing.ts";
export { validateRoutingPolicy } from "./routing-policy.ts";
export { deniedPlacements } from "./routing-scope.ts";

export function restrictRouting(
  policy: Extract<RoutingPolicy, { available: true }>,
  selected: NonNullable<ReturnType<typeof selectRoutingScope>>,
  denied: ReadonlySet<string>,
): CheckedRouting | undefined {
  if (
    Object.values(policy.targets).some((target) =>
      denied.has(target.provider.toLowerCase()),
    )
  )
    return;
  const scope = {
    ...selected,
    placements: Object.fromEntries(
      Object.entries(selected.placements).filter(
        ([, placement]) =>
          placement.zoneOrOrg === selected.zoneOrOrg &&
          !denied.has(placement.provider.toLowerCase()),
      ),
    ),
    restrictions: { user: {}, zoneOrOrg: {}, project: {} },
  };
  const targets: Record<string, (typeof policy.targets)[string]> = {};
  function projectRoute(first: string) {
    const ids = eligibleChain(policy, scope, first);
    for (const id of ids) {
      const { fallbacks: _fallbacks, ...target } = policy.targets[id]!;
      targets[id] = target;
    }
    return { target: ids[0] ?? "", ...(ids.length > 1 ? { chain: ids } : {}) };
  }
  const roles = Object.fromEntries(
    Object.entries(policy.roles)
      .filter(([, role]) => matches(scope, role.scope))
      .map(([name, role]) => [name, { ...role, ...projectRoute(role.target) }]),
  );
  const temporary = policy.temporary
    .filter(
      (entry) =>
        Object.hasOwn(roles, entry.role) && matches(scope, entry.scope),
    )
    .map(({ reason: _reason, ...entry }) => ({
      ...entry,
      ...projectRoute(entry.target),
    }));
  return { policy: { available: true, roles, temporary, targets }, scope };
}
