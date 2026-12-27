import { expect, test } from "bun:test";
import { cpSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { blockProject } from "../fixtures/block-project.ts";

const example = resolve(import.meta.dirname, "../../examples/external-hello");
const source = { name: "@example/greeter", version: "1.0.0" };

test("adding an outside program's package again keeps its version and digest", async () => {
  await using p = await blockProject(
    "schemaVersion: forge.config/1\nblocks: {}\n",
  );
  const folder = join(p.root, "node_modules", source.name);
  cpSync(example, folder, { recursive: true });
  writeFileSync(join(folder, "package.json"), JSON.stringify(source));
  const { digest } = p.ok(
    await p.call("block.check", { path: source.name }),
  ) as { digest: string };
  const document = `schemaVersion: forge.config/1
blocks:
  greeter:
    source: { package: "${source.name}", version: ${source.version}, digest: "${digest}" } # agreed
`;
  writeFileSync(join(p.root, ".forge/config.yaml"), document);
  p.ok(await p.call("block.add", { path: source.name }));
  expect(p.read()).toBe(document);
}, 30_000);
