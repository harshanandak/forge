import { expect, test } from "bun:test";
import { posix } from "node:path";
import {
  inactiveSubsystemRoots,
  subsystemScope,
} from "../../tools/ci/subsystem-scope.ts";
import config from "../../tsconfig.json" with { type: "json" };
import { importsOf } from "./lib/imports.ts";
import { CODE_FILE, listRepoFiles, readRepoFiles } from "./lib/repo.ts";

const aliases = new Map<string, string[]>(
  Object.entries(config.compilerOptions.paths),
);

function reachableFiles(roots: readonly string[]) {
  const files = new Set(listRepoFiles());
  const reached = new Set(
    [...files].filter(
      (path) =>
        CODE_FILE.test(path) &&
        roots.some((root) => path === root || path.startsWith(root + "/")),
    ),
  );
  expect(reached.size).toBeGreaterThan(0);
  for (const path of reached) {
    if (!CODE_FILE.test(path)) continue;
    for (const file of readRepoFiles([path])) {
      for (const specifier of importsOf(file)) {
        const target = specifier.startsWith(".")
          ? posix.join(posix.dirname(path), specifier)
          : aliases.get(specifier)?.[0];
        if (!target) continue;
        const dependency = posix.normalize(target);
        if (files.has(dependency)) reached.add(dependency);
      }
    }
  }
  return reached;
}

for (const subsystem of ["cloud", "team"] as const) {
  test(`CI typechecks ${subsystem} when a transitive dependency changes`, () => {
    const roots = inactiveSubsystemRoots({
      [`CI_${subsystem.toUpperCase()}`]: "false",
    });
    const gaps = [...reachableFiles(roots)].filter(
      (path) => !subsystemScope([path])[subsystem],
    );
    expect(gaps.sort()).toEqual([]);
  }, 30000);
}
