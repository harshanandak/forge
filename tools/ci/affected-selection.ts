import type { DependencyInventory } from "./affected-dependencies.ts";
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
