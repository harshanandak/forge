import { nodeProjectPathProbe } from "../adapters/fs/project-files.ts";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, relative, sep } from "node:path";
import {
  outsideRepository,
  realFileProbe,
} from "../adapters/process/resolve.ts";
import type { ProcessPort } from "../ports/process.ts";

function canonicalPath(path: string): string {
  const canonical = nodeProjectPathProbe(path).realRoot();
  if (canonical === undefined) throw new Error("Cannot canonicalize path");
  return canonical;
}

function within(base: string, target: string): boolean {
  const from = relative(base, target);
  return (
    from === "" ||
    (from !== ".." && !from.startsWith(".." + sep) && !isAbsolute(from))
  );
}

export function fullyAbsolute(path: string): boolean {
  return (
    isAbsolute(path) &&
    (process.platform !== "win32" ||
      /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(path))
  );
}

export function resolveOutside(
  executor: ProcessPort,
  name: string,
  env: Readonly<Record<string, string>>,
  root: string | readonly string[],
  options?: {
    selected?: (lexical: string) => void;
    rejectRepositories?: boolean;
  },
): ReturnType<ProcessPort["resolve"]> {
  const pathKey =
    Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  let reason = "No eligible absolute PATH entry for Git";
  const none = (): ReturnType<ProcessPort["resolve"]> => ({
    kind: "unavailable",
    reason,
    remedy:
      "Install Git outside any repository and add its absolute directory to PATH.",
  });
  const excluded: string[] = [];
  const admitsDirectories = (...paths: string[]) =>
    !options?.rejectRepositories ||
    paths.every((path) => outsideRepository(path, env));
  const temps = [tmpdir()];
  for (const key of Object.keys(env))
    if (["TEMP", "TMP", "TMPDIR"].includes(key.toUpperCase()))
      temps.push(env[key]!);
  try {
    for (const path of typeof root === "string" ? [root] : root)
      excluded.push(path, realFileProbe.realpath(path));
    for (const temp of temps)
      if (temp) excluded.push(temp, realFileProbe.realpath(temp));
  } catch {
    reason = "Cannot canonicalize a scoped root or temporary directory";
    return none();
  }
  for (const entry of (env[pathKey] ?? "").split(delimiter)) {
    const directory = entry.trim().replace(/^"(.*)"$/, "$1");
    if (!directory || !fullyAbsolute(directory)) continue;
    let realDirectory: string;
    try {
      realDirectory = canonicalPath(directory);
      if (!admitsDirectories(directory, realDirectory)) {
        reason = "Rejected PATH entry inside a repository";
        continue;
      }
    } catch {
      reason = `Cannot canonicalize Git PATH entry ${directory}`;
      continue;
    }
    if (
      [directory, realDirectory].some(
        (candidate) =>
          excluded.some((base) => within(base, candidate)) ||
          /[\\/]node_modules[\\/]\.bin(?:[\\/]|$)/i.test(candidate),
      )
    ) {
      reason = `Rejected Git PATH entry ${directory}: inside a scoped root, temporary directory or node_modules/.bin`;
      continue;
    }
    const found = executor.resolve(name, { ...env, [pathKey]: directory });
    if (found.kind !== "resolved") {
      reason = found.reason;
      continue;
    }
    let canonical: string;
    try {
      canonical = canonicalPath(found.path);
      if (!admitsDirectories(dirname(found.path), dirname(canonical))) {
        reason = "Rejected executable inside a repository";
        continue;
      }
    } catch {
      reason = `Cannot canonicalize Git candidate ${found.path}`;
      continue;
    }
    if (
      [found.path, canonical].some(
        (candidate) =>
          excluded.some((base) => within(base, candidate)) ||
          /[\\/]node_modules[\\/]\.bin[\\/]/i.test(candidate),
      )
    ) {
      reason = `Rejected Git candidate ${found.path} (canonical ${canonical}): inside a scoped root, temporary directory or node_modules/.bin`;
      continue;
    }
    options?.selected?.(found.path);
    return { kind: "resolved", path: canonical };
  }
  return none();
}
