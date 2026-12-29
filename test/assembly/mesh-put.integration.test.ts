import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
test("authenticated mesh put transfers and faults", () => {
  const result = spawnSync(
    "node",
    [join(import.meta.dirname, "mesh-put-cases.ts")],
    { encoding: "utf8", timeout: 90000 },
  );
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 95000);
