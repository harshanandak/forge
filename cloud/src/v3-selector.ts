import { isProjectName } from "./project-name.ts";

export interface V3ProjectList {
  readonly names: readonly string[];
  readonly reason?: string;
}

export function parseV3Projects(value: unknown): V3ProjectList {
  if (value === undefined || value === null || value === "")
    return { names: [] };
  if (typeof value !== "string")
    return {
      names: [],
      reason: "FORGE_V3_PROJECTS must be a comma-separated string",
    };
  const names = value.split(",");
  const seen = new Set<string>();
  for (const name of names) {
    if (!isProjectName(name))
      return {
        names: [],
        reason: "FORGE_V3_PROJECTS has an invalid project name",
      };
    if (seen.has(name))
      return {
        names: [],
        reason: "FORGE_V3_PROJECTS has a duplicate project name",
      };
    seen.add(name);
  }
  return { names };
}
