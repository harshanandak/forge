import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { BlockManifest } from "../../src/generated/types.ts";
import {
  blockPackageProblems,
  builtBlockEntry,
} from "../../tools/check-block-package.ts";
import { repoRoot } from "./lib/repo.ts";

test("every optional block in blocks/ is a complete package", () => {
  const blocks = join(repoRoot, "blocks");
  const found = (existsSync(blocks) ? readdirSync(blocks) : []).flatMap(
    (name) => {
      const folder = join(blocks, name);
      const manifestPath = join(folder, "forge.block.json");
      if (existsSync(manifestPath)) {
        const manifest = JSON.parse(
          readFileSync(manifestPath, "utf8"),
        ) as BlockManifest;
        const built = builtBlockEntry(folder, manifest, repoRoot);
        if (built !== undefined && !existsSync(built)) return [];
      }
      return [[name, blockPackageProblems(folder)] as const];
    },
  );
  expect(found.filter(([, problems]) => problems.length > 0)).toEqual([]);
}, 60_000);
