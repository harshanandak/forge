import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { blockCapture } from "../src/assembly/capture.ts";
import { captureBlock } from "../src/core/catalog/index.ts";
import { digest } from "../src/core/trust/index.ts";
import { writeGenerated } from "./gen/write.ts";

const MANIFEST = "forge.block.json";

export function checkShippedBlocks(blocks: string): string[] {
  const folders = readdirSync(blocks)
    .map((name) => join(blocks, name))
    .filter((folder) => existsSync(join(folder, MANIFEST)));
  if (folders.length === 0) throw new Error(`no blocks to check in ${blocks}`);
  return folders.flatMap((folder) => {
    try {
      const block = captureBlock(folder, blockCapture);
      return [digest(readFileSync(join(folder, MANIFEST))), block.digest];
    } catch (error) {
      throw new Error(`shipped block ${folder} failed its schema check`, {
        cause: error,
      });
    }
  });
}

if (import.meta.main) {
  const blocks = join(import.meta.dirname, "../dist/src/blocks");
  writeGenerated(
    join(blocks, "checked.json"),
    JSON.stringify(checkShippedBlocks(blocks)) + "\n",
  );
}
