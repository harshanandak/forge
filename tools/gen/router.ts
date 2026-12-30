import { existsSync } from "node:fs";
import { join } from "node:path";
import { writeGenerated } from "./write.ts";
export async function writeRouter(root: string): Promise<void> {
  if (!existsSync(join(root, "src/blocks/routing"))) return;
  const result = await Bun.build({
    entrypoints: [join(import.meta.dirname, "router-entry.ts")],
    target: "node",
    format: "cjs",
    minify: true,
  });
  if (!result.success || !result.outputs[0])
    throw new AggregateError(result.logs, "Cannot bundle routing");
  writeGenerated(
    join(root, "blocks/routing/index.cjs"),
    await result.outputs[0].text(),
  );
}
