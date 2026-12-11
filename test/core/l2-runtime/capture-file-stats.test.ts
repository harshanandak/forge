import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  renameSync,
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
    const counts = new Map<string, number>();
    for (const path of stats) counts.set(path, (counts.get(path) ?? 0) + 1);
    const block = realpathSync.native(join(root, "block"));
    const perFile = [...counts]
      .filter(([path]) => path !== block)
      .map(([, count]) => count);
    assert.deepEqual(perFile.sort(), [1, 1]);
    assert.equal(counts.get(block), 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 5000);

test("capture refuses a root replaced after open even when the opened path still matches", () => {
  const parent = mkdtempSync(join(tmpdir(), "capture-root-replaced-"));
  try {
    const block = join(parent, "block");
    mkdirSync(block);
    writeFileSync(join(block, "one"), "before");
    const opened = createNodeFileCapture().open(block).value;
    renameSync(block, join(parent, "moved"));
    mkdirSync(block);
    writeFileSync(join(block, "one"), "after");
    assert.throws(() => opened.read("one", 100), /INPUT_CONFLICT/);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}, 5000);
