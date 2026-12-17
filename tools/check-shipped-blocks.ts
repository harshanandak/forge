import { existsSync, readdirSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { blockCapture } from "../src/assembly/capture.ts";
import { captureBlock } from "../src/core/catalog/index.ts";
import { digest } from "../src/core/trust/index.ts";
import { writeGenerated } from "./gen/write.ts";

function withoutPath(message: string, root: string): string {
  return [root, realpathSync.native(root)]
    .flatMap((path) => [path, path.replaceAll("\\", "/")])
    .reduce((text, path) => text.replaceAll(path, "blocks"), message);
}

export function checkShippedBlocks(
  blocks: string,
  capture = blockCapture,
): string[] {
  const folders = (existsSync(blocks) ? readdirSync(blocks) : [])
    .map((name) => join(blocks, name))
    .filter((folder) => existsSync(join(folder, "forge.block.json")));
  if (folders.length === 0)
    throw new Error("the build output has no blocks to check");
  const digests: string[] = [];
  const failures: string[] = [];
  for (const folder of folders)
    try {
      const block = captureBlock(folder, capture);
      digests.push(digest(block.text("block.json")), block.digest);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      failures.push(
        `shipped block ${basename(folder)} failed its schema check: ${withoutPath(detail, blocks)}`,
      );
    }
  if (failures.length > 0) throw new Error(failures.join("\n"));
  return digests;
}

if (import.meta.main) {
  const blocks = join(import.meta.dirname, "../dist/src/blocks");
  try {
    writeGenerated(
      join(blocks, "checked.json"),
      JSON.stringify(checkShippedBlocks(blocks)) + "\n",
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(withoutPath(detail, blocks));
    process.exitCode = 1;
  }
}
