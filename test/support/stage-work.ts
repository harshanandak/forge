import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { inlineWorkPrimitives } from "../../tools/bundle-work-primitives.ts";

const blocks = resolve(import.meta.dirname, "../../src/blocks");

export async function stageWork(target: string): Promise<string> {
  const source = join(blocks, "work");
  cpSync(source, target, {
    recursive: true,
    filter: (path) => !path.endsWith(".cts"),
  });
  writeFileSync(
    join(target, "entry.cjs"),
    await inlineWorkPrimitives(
      new Bun.Transpiler({ loader: "ts" }).transformSync(
        readFileSync(join(source, "entry.cts"), "utf8"),
      ),
      join(source, "record-primitives.ts"),
    ),
  );
  return target;
}
