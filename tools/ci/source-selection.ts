import { posix } from "node:path";
import type { DependencyInventory } from "./affected-dependencies.ts";
import { nodeSensitive } from "./node-sensitive.ts";
import { isSharedCiInput } from "./windows-risk.ts";

export function selectAffectedSourceFiles(
  files: readonly string[],
  changedPaths: readonly string[],
  inventory: DependencyInventory,
): readonly string[] {
  if (
    inventory.uncertainties.length > 0 ||
    changedPaths.length === 0 ||
    changedPaths.some(isSharedCiInput)
  )
    return files;
  const { consumers, unknownPaths } = inventory.consumersOf(changedPaths);
  if (
    unknownPaths.length > 0 ||
    changedPaths.some(
      (path) => !files.includes(path) && !inventory.reverseConsumers.has(path),
    )
  )
    return files;
  const affected = new Set([...changedPaths, ...consumers]);
  const selected = files.filter((path) => affected.has(path));
  return selected.length > 0 ? selected : files;
}

export function selectSourceFiles(files: string[], major: string): string[] {
  if (major !== "24" && major !== "26")
    throw new Error("expected Node 24 or 26");
  return files.filter((file) => major === "24" || file in nodeSensitive);
}

// Conservative: include executable literals, shell shims and configured Node paths.
// Follow local test/tool helpers too; Node built-ins executed by Bun alone do not qualify.
export function nodeReferences(
  files: readonly { path: string; text: string }[],
): string[] {
  const byPath = new Map(files.map((file) => [file.path, file.text]));
  const node =
    /["'`]node(?:\.exe)?(?:["'`]|[ \t])|\bNODE_(?:EXE|PATH|BINARY)\b|process\.(?:versions\.node|version)\b|(?:exec|env) node\b/i;
  const npm =
    /\b(?:spawn(?:Sync)?|exec(?:File)?(?:Sync)?)\s*\(\s*\[?\s*["'`](?:npm|npx)(?:\.cmd)?(?:["'`]|[ \t])/i;
  const imports =
    /(?:from\s*|import\s*\(|require\s*\(|import\s*)["'](\.[^"']+)["']/g;
  const references = (path: string, seen: Set<string>): boolean => {
    if (seen.has(path)) return false;
    seen.add(path);
    const text = byPath.get(path);
    if (text === undefined) return false;
    if (node.test(text) || npm.test(text)) return true;
    return [...text.matchAll(imports)].some((match) => {
      const dependency = posix.normalize(
        posix.join(posix.dirname(path), match[1]!),
      );
      return (
        /^(test|tools|hub\/test)\//.test(dependency) &&
        references(dependency, seen)
      );
    });
  };
  return files
    .filter(
      ({ path }) =>
        path.endsWith(".test.ts") &&
        !path.endsWith("packed.integration.test.ts") &&
        references(path, new Set()),
    )
    .map(({ path }) => path);
}
