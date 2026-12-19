import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { repoRoot } from "./lib/repo.ts";

test("the detached reply refresher keeps general providers out of its static imports", () => {
  const scanner = new Bun.Transpiler({ loader: "ts" });
  const assembly = resolve(repoRoot, "src/assembly");
  const files = new Set([resolve(assembly, "cloud-refresher-process.ts")]);
  for (const file of files) {
    for (const entry of scanner.scan(readFileSync(file, "utf8")).imports) {
      if (entry.kind === "import-statement" && entry.path.startsWith("."))
        files.add(resolve(dirname(file), entry.path));
    }
  }
  expect(files.has(resolve(assembly, "providers.ts"))).toBe(false);
}, 5000);
