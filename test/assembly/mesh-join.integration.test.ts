import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("Node joins devices over TLS and exits without open streams or timers", () => {
  const result = spawnSync(
    "node",
    [fileURLToPath(new URL("./mesh-join-cases.ts", import.meta.url))],
    { encoding: "utf8", timeout: 20000 },
  );
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 25000);
