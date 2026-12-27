import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { repoRoot } from "./lib/repo.ts";

test("no command, route or provider reaches the folder choice yet", () => {
  const sources = ["src", "cloud/src", "bin"].flatMap((root) =>
    [...new Bun.Glob("**/*.ts").scanSync(resolve(repoRoot, root))].map(
      (file) => `${root}/${file.replaceAll("\\", "/")}`,
    ),
  );
  const users = (text: RegExp) =>
    sources.filter((file) =>
      text.test(readFileSync(resolve(repoRoot, file), "utf8")),
    );
  expect(sources).toContain("src/blocks/device/folder.ts");
  expect(sources).toContain("src/adapters/fs/device-session.ts");
  expect(users(/device\/folder\.[jt]s/)).toEqual([
    "src/adapters/fs/device-session.ts",
  ]);
  expect(users(/device-session\.[jt]s/)).toEqual([]);
  expect(users(/device-read-files\.[jt]s/)).toEqual([]);
  expect(users(/\bprotectedFolders\b|["']device-access["']/)).toEqual([
    "src/adapters/fs/device-identity.ts",
  ]);
}, 10_000);
