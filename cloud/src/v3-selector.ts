import { isProjectName } from "./project-name.ts";

export interface V3ProjectList {
  readonly names: readonly string[];
  readonly reason?: string;
}

const reject = (reason: string): V3ProjectList => ({ names: [], reason });

export function parseV3Projects(value: unknown): V3ProjectList {
  if (value === undefined || value === null || value === "")
    return { names: [] };
  if (typeof value !== "string")
    return reject("FORGE_V3_PROJECTS must be a comma-separated string");
  const names = value.split(",");
  for (const [at, name] of names.entries()) {
    if (!isProjectName(name))
      return reject("FORGE_V3_PROJECTS has an invalid project name");
    if (names.indexOf(name) !== at)
      return reject("FORGE_V3_PROJECTS has a duplicate project name");
  }
  return { names };
}
