import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("Node connects two configured devices and exits without open sockets, timers or listeners", () => {
  const result = spawnSync(
    "node",
    [fileURLToPath(new URL("./mesh-node-cases.ts", import.meta.url))],
    { encoding: "utf8", timeout: 30000 },
  );
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 35000);
