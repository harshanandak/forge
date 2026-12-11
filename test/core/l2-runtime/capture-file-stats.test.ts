import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeFileCapture } from "../../../src/adapters/node-runtime/capture.ts";

test("capture stats each block file once before and once after open", () => {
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
    assert.deepEqual(perFile.sort(), [2, 2]);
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

test("capture refuses an intermediate swap restored before validation", () => {
  const parent = mkdtempSync(join(tmpdir(), "capture-swap-restored-"));
  try {
    const block = join(parent, "block");
    mkdirSync(join(block, "nested"), { recursive: true });
    mkdirSync(join(parent, "outside"));
    writeFileSync(join(block, "nested", "entry"), "inside");
    writeFileSync(join(parent, "outside", "entry"), "outside");
    let resolutions = 0;
    const capture = createNodeFileCapture(undefined, (path) => {
      resolutions += 1;
      if (resolutions === 3) {
        renameSync(join(block, "nested"), join(block, "link"));
        renameSync(join(block, "saved"), join(block, "nested"));
      }
      const resolved = realpathSync.native(path);
      if (resolutions === 2) {
        renameSync(join(block, "nested"), join(block, "saved"));
        symlinkSync(join(parent, "outside"), join(block, "nested"), "junction");
      }
      return resolved;
    });
    assert.throws(
      () => capture.open(block).value.read("nested/entry", 100),
      /INPUT_CONFLICT/,
    );
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}, 5000);

test("capture refuses a file replaced between its stat and open", () => {
  const root = mkdtempSync(join(tmpdir(), "capture-file-replaced-"));
  try {
    const block = join(root, "block");
    mkdirSync(block);
    writeFileSync(join(block, "one"), "before");
    const capture = createNodeFileCapture(() => {
      renameSync(join(block, "one"), join(block, "one.saved"));
      writeFileSync(join(block, "one"), "after");
    });
    assert.throws(
      () => capture.open(block).value.read("one", 100),
      /INPUT_CONFLICT/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 5000);
