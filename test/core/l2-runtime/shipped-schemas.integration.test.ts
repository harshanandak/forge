import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blockCapture } from "../../../src/assembly/capture.ts";
import { captureBlock } from "../../../src/core/catalog/index.ts";
import { checkShippedBlocks } from "../../../tools/check-shipped-blocks.ts";

setDefaultTimeout(30_000);

const built = join(import.meta.dirname, "../../../dist/src/blocks");
const base = mkdtempSync(join(tmpdir(), "shipped-schemas-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const recorded = new Set(
  JSON.parse(readFileSync(join(built, "checked.json"), "utf8")) as string[],
);
const names = readdirSync(built).filter((name) =>
  existsSync(join(built, name, "forge.block.json")),
);
const startup = (folder: string) =>
  captureBlock(folder, blockCapture, undefined, true, recorded);

function copyOfServe(name: string) {
  const blocks = join(base, name);
  const folder = join(blocks, "serve");
  cpSync(join(built, "serve"), folder, { recursive: true });
  const { manifest } = captureBlock(folder, blockCapture);
  const input = join(folder, Object.values(manifest.operations)[0]!.input);
  return { blocks, folder, manifest, input };
}

test("the build recorded exactly the blocks it ships", () => {
  expect(new Set(checkShippedBlocks(built))).toEqual(recorded);
  expect(recorded.size).toBe(names.length * 2);
});

test.each(names)(
  "the shipped %s block answers the same as when every schema is checked first",
  (name) => {
    const folder = join(built, name);
    const checked = captureBlock(folder, blockCapture);
    const shipped = startup(folder);
    expect(recorded.has(shipped.digest)).toBe(true);
    expect(shipped.digest).toBe(checked.digest);
    expect(shipped.manifest).toEqual(checked.manifest);
    const { operations, configSchema } = checked.manifest;
    const paths = Object.values(operations).flatMap((op) => [
      op.input,
      op.output,
    ]);
    if (configSchema !== undefined) paths.push(configSchema);
    for (const path of paths) {
      expect(shipped.resolvedSchema(path)).toEqual(
        checked.resolvedSchema(path),
      );
      expect(shipped.mcpSchema(path)).toEqual(checked.mcpSchema(path));
      for (const value of [{}, { unexpected: 1 }, [], null, "text"])
        expect(shipped.problems(path, value, true)).toEqual(
          checked.problems(path, value, true),
        );
    }
  },
);

test.each([
  ["an unknown keyword", '{ "type": "object", "surprise": true }'],
  ["a reference to nothing", '{ "$ref": "missing.json" }'],
  ["broken JSON", '{ "type": '],
])("the build and startup both refuse a schema with %s", (name, schema) => {
  const { blocks, folder, input } = copyOfServe(name);
  expect(() => startup(folder)).not.toThrow();
  writeFileSync(input, schema);
  expect(() => checkShippedBlocks(blocks)).toThrow(/failed its schema check/);
  expect(() => startup(folder)).toThrow();
});

test("the build and startup both refuse a bad manifest", () => {
  const { blocks, folder, manifest } = copyOfServe("bad-manifest");
  writeFileSync(
    join(folder, "forge.block.json"),
    JSON.stringify({ ...manifest, surprise: true }),
  );
  expect(() => checkShippedBlocks(blocks)).toThrow(/failed its schema check/);
  expect(() => startup(folder)).toThrow();
});

test("a build with no blocks to check is refused", () => {
  const empty = mkdtempSync(join(base, "empty-"));
  expect(() => checkShippedBlocks(empty)).toThrow(/no blocks to check/);
});
