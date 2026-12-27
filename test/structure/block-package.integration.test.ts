import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { blockPackageProblems } from "../../tools/check-block-package.ts";
import { repoRoot } from "./lib/repo.ts";

test("every optional block in blocks/ is a complete package", () => {
  const blocks = join(repoRoot, "blocks");
  const found = (existsSync(blocks) ? readdirSync(blocks) : []).map((name) => [
    name,
    blockPackageProblems(join(blocks, name)),
  ]);
  expect(found.filter(([, problems]) => problems!.length > 0)).toEqual([]);
}, 60_000);
