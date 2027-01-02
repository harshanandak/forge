import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { blockCapture } from "../src/assembly/capture.ts";
import {
  codeFile,
  packBlock,
  type PackedBlock,
} from "../src/core/catalog/index.ts";
import type { BlockManifest } from "../src/generated/types.ts";
import { importProblems } from "./block-import-problems.ts";
import { writeGenerated } from "./gen/write.ts";

export interface PackedShippedBlocks {
  readonly schemaVersion: 1;
  readonly blocks: Readonly<Record<string, PackedBlock>>;
}

function withoutPath(message: string, root: string): string {
  return [root, realpathSync.native(root)]
    .flatMap((path) => [path, path.replaceAll("\\", "/")])
    .reduce((text, path) => text.replaceAll(path, "blocks"), message);
}

export function packShippedBlocks(
  blocks: string,
  capture = blockCapture,
): { readonly digests: string[]; readonly packed: PackedShippedBlocks } {
  const names = (existsSync(blocks) ? readdirSync(blocks) : [])
    .filter((name) => existsSync(join(blocks, name, "forge.block.json")))
    .sort();
  if (names.length === 0)
    throw new Error("the build output has no blocks to check");
  const digests: string[] = [];
  const packedBlocks: Record<string, PackedBlock> = {};
  const failures: string[] = [];
  for (const name of names)
    try {
      const { packed, manifestDigest } = packBlock(join(blocks, name), capture);
      digests.push(manifestDigest, packed.digest);
      packedBlocks[name] = packed;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      failures.push(
        `shipped block ${basename(name)} failed its schema check: ${withoutPath(detail, blocks)}`,
      );
    }
  if (failures.length > 0) throw new Error(failures.join("\n"));
  return {
    digests,
    packed: { schemaVersion: 1, blocks: packedBlocks },
  };
}

export function checkShippedBlocks(
  blocks: string,
  capture = blockCapture,
): string[] {
  return packShippedBlocks(blocks, capture).digests;
}

function hasShippedBlocks(blocks: string): boolean {
  return (
    existsSync(blocks) &&
    readdirSync(blocks).some((name) =>
      existsSync(join(blocks, name, "forge.block.json")),
    )
  );
}

if (import.meta.main) {
  const dist = join(import.meta.dirname, "../dist");
  const roots = [join(dist, "src/blocks"), join(dist, "blocks")];
  let current = roots[0]!;
  try {
    for (const blocks of roots) {
      if (!hasShippedBlocks(blocks)) continue;
      current = blocks;
      const { digests, packed } = packShippedBlocks(blocks);
      if (blocks === roots[1]) {
        const problems = Object.keys(packed.blocks).flatMap((name) => {
          const dir = join(blocks, name);
          const manifest = JSON.parse(
            readFileSync(join(dir, "forge.block.json"), "utf8"),
          ) as BlockManifest;
          const entry = codeFile(manifest);
          return importProblems(
            entry,
            readFileSync(join(dir, entry), "utf8"),
            manifest.external !== undefined,
          );
        });
        if (problems.length > 0) throw new Error(problems.join("\n"));
      }
      writeGenerated(
        join(blocks, "checked.json"),
        JSON.stringify(digests) + "\n",
      );
      writeGenerated(
        join(blocks, "packed.json"),
        JSON.stringify(packed) + "\n",
      );
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(withoutPath(detail, current));
    process.exitCode = 1;
  }
}
