import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  statSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeFileCapture } from "../../../src/adapters/node-runtime/capture.ts";

test("capture stats each block file once per read", () => {
  const root = mkdtempSync(join(tmpdir(), "capture-stat-once-"));
  try {
    mkdirSync(join(root, "block", "nested"), { recursive: true });
    writeFileSync(join(root, "block", "one"), "one");
    writeFileSync(join(root, "block", "nested", "two"), "two");
    const stats: string[] = [];
    const capture = createNodeFileCapture(
      undefined,
      undefined,
      (path, options) => {
        stats.push(String(path));
        return statSync(path, options);
      },
    );
    const opened = capture.open(join(root, "block")).value;
    opened.read("one", 100);
    opened.read("nested/two", 100);
    assert.equal(stats.length, 3);
    assert.equal(new Set(stats).size, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 5000);
