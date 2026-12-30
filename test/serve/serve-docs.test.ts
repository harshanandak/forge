import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("serve documents stopping the old build before switching versions", () => {
  const guide = readFileSync(
    new URL("../../docs/serve.md", import.meta.url),
    "utf8",
  );
  expect(guide.replace(/\s+/g, " ")).toMatch(
    /stop the running server before switching Forge builds.*shared lock/i,
  );
}, 5000);
