import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { repoRoot } from "./lib/repo.ts";

test("only the serve bridge reaches device requests", () => {
  const sources = ["src", "cloud/src"].flatMap((root) =>
    [...new Bun.Glob("**/*.ts").scanSync(resolve(repoRoot, root))].map(
      (file) => `${root}/${file.replaceAll("\\", "/")}`,
    ),
  );
  const users = sources.filter((file) =>
    readFileSync(resolve(repoRoot, file), "utf8").includes(
      "serve-device-requests",
    ),
  );
  expect(sources).toContain("cloud/src/serve-device-requests.ts");
  expect(users).toEqual(["cloud/src/serve-bridge.ts"]);
}, 5000);
