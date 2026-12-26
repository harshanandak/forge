import { test, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { meshContract } from "./node-mesh.contract.ts";
import { adapter } from "./mesh-session-fixture.ts";

for (const tcp of [true, false])
  meshContract((peer, key) => adapter(peer.role, key, tcp));

test("Node handles encrypted mesh sessions and exits without open streams", () => {
  const result = spawnSync(
    "node",
    [fileURLToPath(new URL("./mesh-session-cases.ts", import.meta.url))],
    { encoding: "utf8", timeout: 15000 },
  );
  expect(result.status, result.stderr).toBe(0);
}, 20000);
