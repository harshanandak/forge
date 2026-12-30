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

export function regressionGroups(
  commands: Record<string, unknown>,
  files: readonly string[],
) {
  const groups: string[][] = [];
  for (const [name, command] of Object.entries(commands)) {
    if (!name.endsWith("-regression")) continue;
    const match =
      typeof command === "string" &&
      /^bun test(?: --timeout [1-9]\d*)?((?: (?:\.\/)?(?:test|src|field-reports\/test)\/[\w./-]+)+)( --path-ignore-patterns '\*\*\/packed\.integration\.test\.ts')?$/.exec(
        command,
      );
    if (!match) throw new Error(`Unsupported regression command: ${name}`);
    const members = new Set<string>();
    for (const path of match[1]!.trim().split(" ")) {
      const relative = path.startsWith("./");
      const target = relative ? path.slice(2).replace(/\/+$/, "") : path;
      const found = files.filter(
        (file) =>
          (relative
            ? file === target || file.startsWith(target + "/")
            : file.includes(target)) &&
          !(match[2] && file.endsWith("/packed.integration.test.ts")),
      );
      if (!found.length) throw new Error(`${name}: missing test path ${path}`);
      for (const file of found) {
        if (!file.endsWith(".test.ts"))
          throw new Error(`${name}: no test job runs ${file}`);
        members.add(file);
      }
    }
    groups.push([...members]);
  }
  return groups;
}

export function expandRegressions(
  groups: string[][],
  selected: readonly string[],
  packed = false,
) {
  const pending = new Set(selected);
  const covered = new Set<string>();
  const packedMembers = groups
    .flat()
    .filter((file) => file.endsWith("packed.integration.test.ts"));
  if (packed) for (const member of packedMembers) pending.add(member);
  for (const file of pending) {
    if (!packed && file.endsWith("packed.integration.test.ts")) {
      packed = true;
      for (const member of packedMembers) pending.add(member);
    }
    for (const group of groups) {
      if (!group.includes(file)) continue;
      for (const member of group) {
        pending.add(member);
        covered.add(member);
      }
    }
  }
  return {
    tests: [...covered]
      .filter((file) => !file.endsWith("packed.integration.test.ts"))
      .sort(),
    packed: [...covered].some((file) =>
      file.endsWith("packed.integration.test.ts"),
    ),
  };
}
export function regressionCommands(text: string) {
  const config = Bun.YAML.parse(text) as {
    blocks: { check: { config: { commands: Record<string, unknown> } } };
  };
  const commands = config.blocks.check.config.commands;
  if (!commands || typeof commands !== "object" || Array.isArray(commands))
    throw new Error("Expected configured check commands");
  return commands;
}
