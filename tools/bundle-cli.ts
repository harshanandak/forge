import { readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { writeGenerated } from "./gen/write.ts";

const PREFIX = "cli-";
const ENTRIES = ["daemon-client", "daemon-launch", "command", "index"];
const SHARED_WITH_SERVE_BRIDGE = [
  "../contract/failure.js",
  "../ports/identity-mint.js",
];
const KEPT_APART = [
  "../version.js",
  "../../bin/forge.js",
  ...SHARED_WITH_SERVE_BRIDGE,
];

export async function bundleCli(dist: string): Promise<readonly string[]> {
  const assembly = join(dist, "src/assembly");
  const binPath = join(dist, "bin/forge.js");
  let bin = readFileSync(binPath, "utf8");
  for (const entry of ENTRIES) {
    const specifier = `"../src/assembly/${entry}.js"`;
    if (bin.split(specifier).length !== 2)
      throw new Error(`Expected one import of ${specifier} in bin/forge.js`);
    bin = bin.replace(specifier, `"../src/assembly/${PREFIX}${entry}.js"`);
  }
  const built = await Bun.build({
    entrypoints: ENTRIES.map((entry) => join(assembly, `${entry}.js`)),
    outdir: assembly,
    root: assembly,
    target: "node",
    format: "esm",
    splitting: true,
    packages: "external",
    sourcemap: "external",
    naming: {
      entry: `${PREFIX}[name].[ext]`,
      chunk: `${PREFIX}[name]-[hash].[ext]`,
    },
    plugins: [
      {
        name: "one-instance",
        setup(build) {
          build.onResolve(
            { filter: /^\.\.?\/.*\.js$/ },
            ({ path, importer }) => {
              const target = resolve(dirname(importer), path);
              const kept = KEPT_APART.find(
                (name) => resolve(assembly, name) === target,
              );
              return kept === undefined
                ? undefined
                : { path: kept, external: true };
            },
          );
        },
      },
    ],
  });
  if (!built.success)
    throw new AggregateError(built.logs, "bundling the CLI failed");
  const written = new Set(built.outputs.map(({ path }) => basename(path)));
  for (const name of readdirSync(assembly))
    if (name.startsWith(PREFIX) && !written.has(name))
      rmSync(join(assembly, name));
  for (const name of written) {
    if (!name.endsWith(".map")) continue;
    const map = JSON.parse(
      readFileSync(join(assembly, name), "utf8"),
    ) as Record<string, unknown>;
    delete map.sourcesContent;
    writeGenerated(join(assembly, name), JSON.stringify(map));
  }
  writeGenerated(binPath, bin);
  return [...written].sort();
}

if (import.meta.main) await bundleCli(resolve(import.meta.dirname, "../dist"));
