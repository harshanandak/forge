import { ForgeFailure } from "../../src/contract/failure.ts";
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
    if (
      names.some(
        (other, index) =>
          index !== at && other.toLowerCase() === name.toLowerCase(),
      )
    )
      return reject("FORGE_V3_PROJECTS has a duplicate project name");
  }
  return { names };
}

export function admittedProjects(
  env: Readonly<Record<string, unknown>>,
): readonly string[] {
  const parsed = parseV3Projects(env.FORGE_V3_PROJECTS);
  if (parsed.reason !== undefined) return [];
  if (parsed.names.length === 0)
    return isProjectName(env.FORGE_CLOUD_PROJECT)
      ? [env.FORGE_CLOUD_PROJECT]
      : [];
  return parsed.names;
}

export function isAdmitted(
  env: Readonly<Record<string, unknown>>,
  name: unknown,
): boolean {
  return typeof name === "string" && admittedProjects(env).includes(name);
}

export function idPrefixOf(
  env: Readonly<Record<string, unknown>>,
  project: string | undefined,
): unknown {
  const listed = env.FORGE_CLOUD_ID_PREFIXES;
  if (listed === undefined || listed === "") return env.FORGE_CLOUD_ID_PREFIX;
  if (typeof listed !== "string") return undefined;
  const pairs = listed.split(",").map((pair) => pair.split("="));
  if (pairs.some((pair) => pair.length !== 2)) return undefined;
  const own = pairs.filter(([name]) => name === project);
  if (own.length === 0) return env.FORGE_CLOUD_ID_PREFIX;
  return own.length === 1 ? own[0]![1] : undefined;
}

export function isLocalSourceProject(
  env: Readonly<Record<string, unknown>>,
  project: string | undefined,
): boolean {
  const parsed = parseV3Projects(env.FORGE_LOCAL_SOURCE_PROJECTS);
  if (parsed.reason || (parsed.names.length && !project))
    throw new ForgeFailure({
      code: "UNAVAILABLE",
      message: "Cannot resolve FORGE_LOCAL_SOURCE_PROJECTS",
      retry: "never",
    });
  return project !== undefined && parsed.names.includes(project);
}
