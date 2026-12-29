import type { ConfigProblem } from "../../contract/config-schema.ts";
import type { VerifiedScope } from "./resolve-route.ts";

type SingleScope = Omit<VerifiedScope, "restrictions">;
type Project = Pick<SingleScope, "placements">;
export type RoutingScope =
  | SingleScope
  | (Pick<SingleScope, "user" | "zoneOrOrg"> & {
      readonly projects: Readonly<Record<string, Project>>;
    });

export function selectRoutingScope(
  scope: RoutingScope,
  project: unknown,
): SingleScope | undefined {
  if ("projects" in scope && Object.hasOwn(scope, "projects")) {
    if (
      typeof project !== "string" ||
      !project ||
      !Object.hasOwn(scope.projects, project)
    )
      return;
    const entry = scope.projects[project];
    if (!entry || !Object.hasOwn(entry, "placements")) return;
    return {
      user: scope.user,
      zoneOrOrg: scope.zoneOrOrg,
      project,
      placements: entry.placements,
    };
  }
  if (
    "project" in scope &&
    Object.hasOwn(scope, "project") &&
    Object.hasOwn(scope, "placements") &&
    (project === undefined || project === scope.project)
  )
    return scope;
  return;
}

export function deniedPlacements(
  scope: RoutingScope,
  denied: readonly string[],
  path: string,
): ConfigProblem[] {
  if (!("projects" in scope) || !Object.hasOwn(scope, "projects")) return [];
  const names = new Set(denied.map((name) => name.toLowerCase()));
  const problems: ConfigProblem[] = [];
  for (const [name, { placements }] of Object.entries(scope.projects))
    for (const [id, placement] of Object.entries(placements))
      if (names.has(placement.provider.toLowerCase()))
        problems.push({
          code: "PROVIDER_DENIED",
          path,
          at: `/profile/routingScope/projects/${name}/placements/${id}/provider`,
          message: "This profile denies the provider named here.",
        });
  return problems;
}
