import { expect, test } from "bun:test";
import { redactDiagnosticPaths } from "../../src/contract/rooted-paths.ts";

test("diagnostics hide complete paths through spaces and punctuation", () => {
  for (const path of [
    String.raw`\Device\HarddiskVolume3\Users\X\model.mjs`,
    String.raw`C:\Users\x\private folder\a b.mjs`,
    String.raw`C:\\Users\\x\\private folder\\a b.mjs`,
    "E:/a b/private (copy)/a b.mjs",
    "/home/x/private folder/a b.mjs",
  ]) {
    expect(redactDiagnosticPaths(`failed: ${path}\nnext`)).toBe(
      "failed: [redacted]\nnext",
    );
  }
}, 5000);
