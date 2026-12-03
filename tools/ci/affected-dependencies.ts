export type DependencyTree = {
  paths: readonly string[];
  readFile(path: string): string | undefined;
  runtimeLoads?: readonly { consumer: string; dependency: string }[];
};

export type DependencyUncertainty = {
  tree: "base" | "tested";
  file: string;
  reason: string;
  reference?: string;
};

export type DependencyInventory = {
  reverseConsumers: ReadonlyMap<string, readonly string[]>;
  uncertainties: readonly DependencyUncertainty[];
  consumersOf(paths: readonly string[]): {
    consumers: string[];
    unknownPaths: string[];
  };
};

export function inventoryDependencies(
  base: DependencyTree,
  tested: DependencyTree,
): Promise<DependencyInventory> {
  const known = new Set([...base.paths, ...tested.paths]);
  return Promise.resolve({
    reverseConsumers: new Map(),
    uncertainties: [],
    consumersOf: (paths) => ({
      consumers: [],
      unknownPaths: paths.filter((path) => !known.has(path)).toSorted(),
    }),
  });
}
