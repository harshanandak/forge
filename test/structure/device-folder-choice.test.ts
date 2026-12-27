import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { repoRoot } from "./lib/repo.ts";

test("only the confirmed folder request reaches the folder choice and the reader", () => {
  const sources = ["src", "cloud/src", "bin"].flatMap((root) =>
    [...new Bun.Glob("**/*.ts").scanSync(resolve(repoRoot, root))].map(
      (file) => `${root}/${file.replaceAll("\\", "/")}`,
    ),
  );
  const users = (text: RegExp) =>
    sources
      .filter((file) =>
        text.test(readFileSync(resolve(repoRoot, file), "utf8")),
      )
      .sort();
  expect(sources).toContain("src/blocks/device/folder.ts");
  const request = "src/assembly/device-folder.ts";
  expect(users(/device\/folder\.[jt]s/)).toEqual([request]);
  expect(users(/device-read-files\.[jt]s/)).toEqual([request]);
  expect(users(/\/device-folder\.[jt]s/)).toEqual([
    "src/assembly/block-enroll.ts",
    "src/assembly/index.ts",
    "src/assembly/providers.ts",
    "src/core/catalog/index.ts",
  ]);
  expect(users(/\bprotectedFolders\b|["']device-access["']/)).toEqual([
    "src/adapters/fs/device-identity.ts",
    request,
  ]);
}, 10_000);
