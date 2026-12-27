import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

type Manifest = {
  version: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, unknown>;
  bin?: unknown;
  os?: string[];
  cpu?: string[];
  scripts?: Record<string, string>;
};

const root = resolve(import.meta.dirname, "../..");
function manifest(dir: string): Manifest {
  return JSON.parse(
    readFileSync(join(dir, "package.json"), "utf8"),
  ) as Manifest;
}

export function installPacked(
  tarball: string,
  consumer: string,
  npm: (args: string[], cwd: string) => string,
  log: (line: string) => void = console.log,
) {
  const start = performance.now();
  const dirs = new Map<string, string>();
  const packages: Record<string, unknown> = {};
  function visit(parent: Manifest) {
    for (const name of Object.keys({
      ...parent.dependencies,
      ...parent.optionalDependencies,
    })) {
      const key = "node_modules/" + name;
      const dir = join(root, key);
      if (
        dirs.has(name) ||
        (parent.optionalDependencies?.[name] && !existsSync(dir))
      )
        continue;
      dirs.set(name, dir);
      const child = manifest(dir);
      const {
        version,
        dependencies,
        optionalDependencies,
        peerDependencies,
        peerDependenciesMeta,
        bin,
        os,
        cpu,
        scripts,
      } = child;
      packages[key] = {
        version,
        dependencies,
        optionalDependencies,
        peerDependencies,
        peerDependenciesMeta,
        bin,
        os,
        cpu,
        hasInstallScript: Boolean(
          scripts?.install || scripts?.postinstall || scripts?.preinstall,
        ),
      };
      visit(child);
    }
  }
  visit(manifest(root));
  const packed = JSON.parse(
    npm(
      ["pack", "--json", "--ignore-scripts", "--offline", ...dirs.values()],
      consumer,
    ),
  ) as { name: string; filename: string }[];
  for (const { name, filename } of Object.values(packed)) {
    Object.assign(packages["node_modules/" + name] as object, {
      resolved: pathToFileURL(join(consumer, filename)).href,
    });
  }
  writeFileSync(
    join(consumer, "package-lock.json"),
    JSON.stringify({ lockfileVersion: 3, packages }),
  );
  npm(
    [
      "install",
      tarball,
      "--no-audit",
      "--no-fund",
      "--offline",
      "--cache",
      join(consumer, ".npm"),
    ],
    consumer,
  );
  log(
    `- installed the tarball with npm in ${Math.round(performance.now() - start)} ms`,
  );
}
