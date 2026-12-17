import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The npm install of the packed tarball. `bun run test:pack` packs and installs once, then runs
 * every packed journey against that one install; a packed suite never packs or installs itself.
 */
export function packedConsumer(): string {
  const consumer = process.env.FORGE_PACKED_CONSUMER;
  if (!consumer)
    throw new Error(
      "packed journeys run against the pack smoke's install: bun run test:pack",
    );
  return consumer;
}

export function runSeparateModules(install: string): void {
  const bin = join(install, "dist/bin/forge.js");
  const bundled = readFileSync(bin, "utf8");
  const separate = bundled.replaceAll("/src/assembly/cli-", "/src/assembly/");
  if (separate === bundled)
    throw new Error("the packed CLI does not run its bundle");
  writeFileSync(bin, separate);
}
