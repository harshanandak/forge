import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { blockCapture } from "../../src/assembly/capture.ts";
import { firstPartyBlocks } from "../../src/assembly/first-party.ts";
import { inlineWorkPrimitives } from "../../tools/bundle-work-primitives.ts";

const blocks = resolve(import.meta.dirname, "../../src/blocks");
const served = new Map<string, { stage: string }[]>();
let uninstall: (() => void) | undefined;

function install(): () => void {
  const original = Object.getOwnPropertyDescriptor(blockCapture, "open")!;
  const open = blockCapture.open.bind(blockCapture);
  blockCapture.open = (root, shipped) =>
    open(served.get(resolve(root))?.at(-1)?.stage ?? root, shipped);
  return () => {
    Object.defineProperty(blockCapture, "open", original);
  };
}

export function serveShipped(
  stages: Readonly<Record<string, string>>,
): () => void {
  const entries = Object.entries(stages).map(([id, stage]) => {
    const url = firstPartyBlocks[id];
    if (url === undefined) throw new Error(`${id} is not a shipped block`);
    return { folder: resolve(fileURLToPath(url)), entry: { stage } };
  });
  for (const { folder, entry } of entries)
    served.set(folder, [...(served.get(folder) ?? []), entry]);
  if (served.size > 0) uninstall ??= install();
  return () => {
    for (const { folder, entry } of entries) {
      const left = (served.get(folder) ?? []).filter((item) => item !== entry);
      if (left.length === 0) served.delete(folder);
      else served.set(folder, left);
    }
    if (served.size > 0) return;
    uninstall?.();
    uninstall = undefined;
  };
}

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

export function stageListed(name: string, target: string): string {
  cpSync(join(blocks, name), target, { recursive: true });
  const { entry } = JSON.parse(
    readFileSync(join(target, "forge.block.json"), "utf8"),
  ) as { entry: string };
  writeFileSync(join(target, entry), "module.exports={};");
  return target;
}

export function serveListed(names: readonly string[], into: string) {
  return serveShipped(
    Object.fromEntries(
      names.map((name) => [
        `forge/${name}`,
        stageListed(name, join(into, name)),
      ]),
    ),
  );
}

export function publishAs(id: string, target: string): string {
  const path = join(target, "forge.block.json");
  const manifest = JSON.parse(readFileSync(path, "utf8")) as object;
  writeFileSync(path, JSON.stringify({ ...manifest, id }));
  return target;
}
