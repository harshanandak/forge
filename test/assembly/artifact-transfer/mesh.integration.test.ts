import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("two verified devices move 16 MiB, and a withdrawal or a cut connection leaves nothing partial", () => {
  const result = spawnSync(
    "node",
    [fileURLToPath(new URL("./mesh-cases.ts", import.meta.url))],
    { encoding: "utf8", timeout: 50_000 },
  );
  expect(result.stdout + result.stderr).toBe("done\n");
  expect(result.status).toBe(0);
}, 60_000);
