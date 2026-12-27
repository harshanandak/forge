import { writeNewDirectoryFiles } from "../../src/adapters/fs/index.ts";
import { createAssembly } from "../../src/assembly/index.ts";
import { dispatch } from "../../src/surface/dispatch.ts";
import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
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

test("block.new scaffolds a valid five-file block that passes block.check", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-block-new-"));
  const deviceRoot = mkdtempSync(join(tmpdir(), "forge-block-device-"));
  try {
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
    const assembly = await createAssembly({ root, deviceRoot });
    try {
      expect(
        await dispatch(
          assembly.catalog,
          "block.check",
          { path: "./my-greeter" },
          { caller: "human" },
        ),
      ).toMatchObject({
        ok: true,
        result: { digest: result.digest, admitted: false },
      });
    } finally {
      await assembly.close();
    }
    const checked = captureBlock(join(root, "my-greeter"), blockCapture);
    expect(checked.digest).toBe(result.digest);
    expect(checked.manifest.id).toBe("local/my-greeter");
    expect(checked.manifest.operations["my-greeter.run"]?.effects).toEqual([]);
  } finally {
    for (const dir of [root, deviceRoot])
      rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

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
}, 30_000);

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
}, 30_000);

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
}, 30_000);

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
          path: join(tmpdir(), "sample-block-outside"),
        }),
      "INPUT_INVALID",
    );
    expect(existsSync(join(root, "ok"))).toBe(false);
  });
}, 30_000);

test("block.new allows agent and human callers and stays non-foreground-only", () => {
  const entry = discoveryOperations.find((item) => item.op === "block.new");
  expect(entry).toBeDefined();
  expect(entry?.declaration.callers).toEqual(["human", "agent"]);
  expect(entry?.declaration.foregroundOnly).not.toBe(true);
  expect(entry?.declaration.effects).toEqual(["files:write"]);
}, 30_000);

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
}, 30_000);

test("block.new quotes paths and refuses Windows device segments", () => {
  withTempRoot((root) => {
    expect(createBlockScaffold(root, { path: "hello world" }).next).toEqual([
      "forge block dev './hello world'",
      "forge block check './hello world'",
    ]);
    for (const name of [
      "Con",
      "NuL.txt",
      "PRN",
      "aux",
      "com1",
      "COM9.txt",
      "lpt1",
      "LPT9.ext",
    ]) {
      expect(() =>
        createBlockScaffold(root, { path: name + "/sample" }),
      ).toThrow("Windows device name");
    }
  });
}, 3000);

test("partial scaffold rollback preserves replacements and unrelated files", () => {
  withTempRoot((root) => {
    const folder = join(root, "partial");
    const first = join(folder, "first");
    expect(() =>
      writeNewDirectoryFiles(root, "partial", {
        first: "original",
        second: "remove me",
        get third(): string {
          renameSync(first, join(folder, "moved"));
          writeFileSync(first, "replacement");
          writeFileSync(join(folder, "other"), "keep");
          throw new Error("write interrupted");
        },
      }),
    ).toThrow("write interrupted");
    expect(readFileSync(first, "utf8")).toBe("replacement");
    expect(readFileSync(join(folder, "other"), "utf8")).toBe("keep");
    expect(existsSync(join(folder, "second"))).toBe(false);
    expect(existsSync(join(folder, "third"))).toBe(false);
  });
}, 3000);

test("unresolvable scaffold targets never expose the checkout root", () => {
  withTempRoot((root) => {
    try {
      createBlockScaffold(root, { path: "x".repeat(300) + "/greeter" });
      throw new Error("expected rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(ForgeFailure);
      expect((error as ForgeFailure).error.message).not.toContain(root);
    }
  });
}, 3000);

test("scaffold titles obey the generated docs limit", () => {
  const schema: unknown = JSON.parse(
    readFileSync(
      join(
        import.meta.dir,
        "../../src/core/catalog/block-new.input.schema.json",
      ),
      "utf8",
    ),
  );
  expect(schema).toMatchObject({ properties: { title: { maxLength: 80 } } });
}, 3000);
