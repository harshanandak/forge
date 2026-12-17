import { existsSync, readdirSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { blockCapture } from "../src/assembly/capture.ts";
import { packBlock, type PackedBlock } from "../src/core/catalog/index.ts";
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

if (import.meta.main) {
  const blocks = join(import.meta.dirname, "../dist/src/blocks");
  try {
    const { digests, packed } = packShippedBlocks(blocks);
    writeGenerated(
      join(blocks, "checked.json"),
      JSON.stringify(digests) + "\n",
    );
    writeGenerated(join(blocks, "packed.json"), JSON.stringify(packed) + "\n");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(withoutPath(detail, blocks));
    process.exitCode = 1;
  }
}
