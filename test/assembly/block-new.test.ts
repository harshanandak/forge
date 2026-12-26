import { expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBlockScaffold } from "../../src/assembly/block-new.ts";
import { blockCapture } from "../../src/assembly/capture.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { captureBlock } from "../../src/core/catalog/index.ts";
import { discoveryOperations } from "../../src/surface/discovery.ts";

setDefaultTimeout(30_000);

function withTempRoot(run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "forge-block-new-"));
  try {
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function expectFailureCode(run: () => unknown, code: string): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ForgeFailure);
  expect((caught as ForgeFailure).error.code).toBe(code);
}

test("block.new scaffolds a valid five-file block that passes block.check", () => {
  withTempRoot((root) => {
    const result = createBlockScaffold(root, { path: "./my-greeter" });
    expect(result.path).toBe("my-greeter");
    expect(result.id).toBe("local/my-greeter");
    expect(result.operation).toBe("my-greeter.run");
    expect(result.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect([...result.files].sort()).toEqual([
      "docs.json",
      "forge.block.json",
      "index.cjs",
      "input.schema.json",
      "output.schema.json",
    ]);
    expect(result.next).toEqual([
      "forge block dev ./my-greeter",
      "forge block check ./my-greeter",
    ]);
    const checked = captureBlock(join(root, "my-greeter"), blockCapture);
    expect(checked.digest).toBe(result.digest);
    expect(checked.manifest.id).toBe("local/my-greeter");
    expect(checked.manifest.operations["my-greeter.run"]?.effects).toEqual([]);
  });
});

test("block.new refuses a non-empty target directory without modifying existing files", () => {
  withTempRoot((root) => {
    const target = join(root, "existing");
    mkdirSync(target);
    writeFileSync(join(target, ".gitkeep"), "keep\n");
    expectFailureCode(
      () => createBlockScaffold(root, { path: "./existing" }),
      "INPUT_CONFLICT",
    );
    expect(readFileSync(join(target, ".gitkeep"), "utf8")).toBe("keep\n");
    expect(existsSync(join(target, "forge.block.json"))).toBe(false);
  });
});

test("block.new refuses an existing empty directory and an existing file", () => {
  withTempRoot((root) => {
    const emptyDir = join(root, "empty-dir");
    mkdirSync(emptyDir);
    expectFailureCode(
      () => createBlockScaffold(root, { path: "./empty-dir" }),
      "INPUT_CONFLICT",
    );
    const filePath = join(root, "plain-file");
    writeFileSync(filePath, "original");
    expectFailureCode(
      () => createBlockScaffold(root, { path: "./plain-file" }),
      "INPUT_CONFLICT",
    );
    expect(readFileSync(filePath, "utf8")).toBe("original");
  });
});

test("block.new refuses a symlinked target and a symlinked parent directory", () => {
  withTempRoot((root) => {
    const outside = mkdtempSync(join(tmpdir(), "forge-block-outside-"));
    try {
      const linkKind = process.platform === "win32" ? "junction" : "dir";
      symlinkSync(outside, join(root, "linked-target"), linkKind);
      expectFailureCode(
        () => createBlockScaffold(root, { path: "./linked-target" }),
        "INPUT_INVALID",
      );
      symlinkSync(outside, join(root, "linked-parent"), linkKind);
      expectFailureCode(
        () => createBlockScaffold(root, { path: "./linked-parent/child" }),
        "INPUT_INVALID",
      );
      expect(existsSync(join(outside, "child"))).toBe(false);
      expect(existsSync(join(outside, "forge.block.json"))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

test("block.new rejects invalid block ids and malformed operation names", () => {
  withTempRoot((root) => {
    expectFailureCode(
      () => createBlockScaffold(root, { path: "./ok", id: "INVALID" }),
      "INPUT_INVALID",
    );
    expectFailureCode(
      () => createBlockScaffold(root, { path: "./ok", id: "../escape/name" }),
      "INPUT_INVALID",
    );
    expectFailureCode(
      () => createBlockScaffold(root, { path: "./ok", id: "forge/core" }),
      "NAME_RESERVED",
    );
    expectFailureCode(
      () =>
        createBlockScaffold(root, { path: "./ok", operation: "not-dotted" }),
      "INPUT_INVALID",
    );
    expectFailureCode(
      () => createBlockScaffold(root, { path: "./ok", operation: "block.run" }),
      "NAME_RESERVED",
    );
    expectFailureCode(
      () =>
        createBlockScaffold(root, {
          path: "./ok",
          operation: "a.run",
        }),
      "INPUT_INVALID",
    );
    expectFailureCode(
      () => createBlockScaffold(root, { path: "../escape" }),
      "INPUT_INVALID",
    );
    expectFailureCode(
      () =>
        createBlockScaffold(root, {
          path: join(tmpdir(), "forge-block-outside-abs"),
        }),
      "INPUT_INVALID",
    );
    expect(existsSync(join(root, "ok"))).toBe(false);
  });
});

test("block.new allows agent and human callers and stays non-foreground-only", () => {
  const entry = discoveryOperations.find((item) => item.op === "block.new");
  expect(entry).toBeDefined();
  expect(entry?.declaration.callers).toEqual(["human", "agent"]);
  expect(entry?.declaration.foregroundOnly).not.toBe(true);
  expect(entry?.declaration.effects).toEqual(["files:write"]);
});

test("block.new derives operation from explicit id even when folder basename is not a slug", () => {
  withTempRoot((root) => {
    const result = createBlockScaffold(root, {
      path: "./123",
      id: "example.org/sample-tool",
    });
    expect(result.id).toBe("example.org/sample-tool");
    expect(result.operation).toBe("sample-tool.run");
    expect(existsSync(join(root, "123", "forge.block.json"))).toBe(true);
  });
});
