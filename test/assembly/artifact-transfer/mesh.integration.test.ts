import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

for (const [name, file] of [
  [
    "two verified devices move 16 MiB, and a withdrawal or a cut connection leaves nothing partial",
    "./mesh-cases.ts",
  ],
  [
    "one block's offer reaches the same block on another device until it is withdrawn, and another block cannot touch it",
    "./service-cases.ts",
  ],
  [
    "a download stops at the next piece when the grant, the block, its version or the device changes, and other offers go on",
    "./revocation-cases.ts",
  ],
] as const)
  test(
    name,
    () => {
      const result = spawnSync(
        "node",
        [fileURLToPath(new URL(file, import.meta.url))],
        { encoding: "utf8", timeout: 50_000 },
      );
      expect(result.stdout + result.stderr).toBe("done\n");
      expect(result.status).toBe(0);
    },
    60_000,
  );
