import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { blockCapture, isPackageName } from "../src/assembly/capture.ts";
import {
  isOfficialBlockId,
  type OfficialBlock,
} from "../src/contract/naming.ts";
import {
  captureInstalledBlock,
  packBlock,
  type PackedBlock,
} from "../src/core/catalog/index.ts";
import { validateSemVer } from "../src/generated/validators.ts";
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

function readJson(path: string): Record<string, unknown> | undefined {
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function listOfficialBlocks(
  packages: string,
  capture = blockCapture,
): OfficialBlock[] {
  const names = (existsSync(packages) ? readdirSync(packages) : [])
    .filter(
      (name) =>
        existsSync(join(packages, name, "package.json")) &&
        existsSync(join(packages, name, "forge.block.json")),
    )
    .sort();
  const official: OfficialBlock[] = [];
  const failures: string[] = [];
  for (const name of names) {
    const dir = join(packages, name);
    try {
      const id = readJson(join(dir, "forge.block.json"))?.id;
      if (typeof id !== "string" || !isOfficialBlockId(id)) continue;
      const pkg = readJson(join(dir, "package.json"));
      const version = validateSemVer(pkg?.version);
      if (
        typeof pkg?.name !== "string" ||
        !isPackageName(pkg.name) ||
        !version.ok
      )
        throw new Error(
          "package.json must declare a valid name and semver version",
        );
      const block = captureInstalledBlock(dir, capture);
      official.push({
        id: block.manifest.id,
        package: pkg.name,
        version: version.value,
        digest: block.digest,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      failures.push(
        `official block ${basename(name)} failed its check: ${withoutPath(detail, packages)}`,
      );
    }
  }
  if (failures.length > 0) throw new Error(failures.join("\n"));
  return official;
}

if (import.meta.main) {
  const blocks = join(import.meta.dirname, "../dist/src/blocks");
  const packages = join(import.meta.dirname, "../blocks");
  try {
    const { digests, packed } = packShippedBlocks(blocks);
    const official = listOfficialBlocks(packages);
    writeGenerated(
      join(blocks, "checked.json"),
      JSON.stringify(digests) + "\n",
    );
    writeGenerated(join(blocks, "packed.json"), JSON.stringify(packed) + "\n");
    writeGenerated(
      join(blocks, "official.json"),
      JSON.stringify(official) + "\n",
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(withoutPath(detail, blocks));
    process.exitCode = 1;
  }
}
