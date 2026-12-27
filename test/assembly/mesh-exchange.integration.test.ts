import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("Node exchanges data between verified devices and exits without open streams or timers", () => {
  const result = spawnSync(
    "node",
    [fileURLToPath(new URL("./mesh-exchange-cases.ts", import.meta.url))],
    { encoding: "utf8", timeout: 20000 },
  );
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 25000);
