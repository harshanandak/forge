import { expect, test } from "bun:test";
import { childStdoutSync } from "./child-stdout-fixture.ts";

test("child stdout sync returns complete JSON from a child that writes in two chunks with a delay", () => {
  const script =
    "process.stdout.write('{\"ok\":'); setTimeout(() => process.stdout.write('true}'), 250);";
  const result = childStdoutSync("node", ["-e", script], { timeout: 20000 });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ ok: true });
}, 30000);
