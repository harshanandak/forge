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
import { pathToFileURL } from "node:url";
import {
  blockCapture,
  captureShippedBlock,
  readCheckedDigests,
  readPackedBlocks,
} from "../../../src/assembly/capture.ts";
import {
  captureBlock,
  capturePackedBlock,
  DEFAULT_CAPTURE_LIMITS,
  type FileCapturePort,
  type PackedBlock,
} from "../../../src/core/catalog/index.ts";
import {
  checkShippedBlocks,
  packShippedBlocks,
} from "../../../tools/check-shipped-blocks.ts";

setDefaultTimeout(30_000);

const built = join(import.meta.dirname, "../../../dist/src/blocks");
const base = mkdtempSync(join(tmpdir(), "shipped-schemas-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const recorded = new Set(
  JSON.parse(readFileSync(join(built, "checked.json"), "utf8")) as string[],
);
const packedFile = pathToFileURL(join(built, "packed.json"));
const packedBuilt = readPackedBlocks(packedFile);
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
    const installed = join(built, name);
    const checked = captureBlock(installed, blockCapture);
    const shipped = startup(installed);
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

test("a manifest changed after its check is not recorded as checked", () => {
  const { blocks, folder, manifest } = copyOfServe("changed-after-check");
  const path = join(folder, "forge.block.json");
  const expected = checkShippedBlocks(blocks);
  const changed = JSON.stringify({ ...manifest, surprise: true });
  const changing: typeof blockCapture = {
    open(root, shipped) {
      const handle = blockCapture.open(root, shipped);
      return {
        ...handle,
        value: {
          ...handle.value,
          read(name, budget) {
            const bytes = handle.value.read(name, budget);
            if (name === "block.json") writeFileSync(path, changed);
            return bytes;
          },
        },
      };
    },
  };
  expect(checkShippedBlocks(blocks, changing)).toEqual(expected);
  expect(readFileSync(path, "utf8")).toBe(changed);
  expect(() => startup(folder)).toThrow();
});

test.each(["bad manifest", "missing file"])(
  "a build error for a %s names the block and no checkout path",
  (kind) => {
    const { blocks, folder, manifest, input } = copyOfServe(`path-${kind}`);
    if (kind === "missing file") rmSync(input);
    else
      writeFileSync(
        join(folder, "forge.block.json"),
        JSON.stringify({ ...manifest, surprise: true }),
      );
    let failure: unknown;
    try {
      checkShippedBlocks(blocks);
    } catch (error) {
      failure = error;
    }
    const { message, cause } = failure as Error;
    expect(message).toStartWith("shipped block serve failed its schema check");
    expect(message.replaceAll("\\", "/")).not.toContain(
      base.replaceAll("\\", "/"),
    );
    expect(cause).toBeUndefined();
  },
);

test.each([
  ["absent", undefined],
  ["cut short", '["sha256:'],
  ["not a list", "{}"],
])("a digest list that is %s proves nothing", (name, content) => {
  const file = join(base, `${name}.json`);
  if (content !== undefined) writeFileSync(file, content);
  expect(readCheckedDigests(pathToFileURL(file)).size).toBe(0);
});

test("a build with no blocks to check is refused", () => {
  const empty = mkdtempSync(join(base, "empty-"));
  expect(() => checkShippedBlocks(empty)).toThrow(/no blocks to check/);
});

test("the build packed every shipped block into one file", () => {
  expect(packedBuilt.size).toBe(names.length);
  expect(JSON.parse(readFileSync(join(built, "packed.json"), "utf8"))).toEqual(
    packShippedBlocks(built).packed,
  );
});

test.each(names)(
  "the packed %s block reads only its manifest and entry from disk and matches full capture",
  (name) => {
    const installed = join(built, name);
    const checked = captureBlock(installed, blockCapture);
    const reads: string[] = [];
    const counting: FileCapturePort = {
      open(root, shipped) {
        const handle = blockCapture.open(root, shipped);
        return {
          ...handle,
          value: {
            ...handle.value,
            read(file, budget) {
              reads.push(file);
              return handle.value.read(file, budget);
            },
          },
        };
      },
    };
    const loaded = captureShippedBlock(
      installed,
      counting,
      undefined,
      packedBuilt,
      recorded,
    );
    expect(reads).toEqual(["block.json", checked.manifest.entry!]);
    expect(loaded.shipped).toBe(true);
    expect(loaded.digest).toBe(checked.digest);
    expect(loaded.manifest).toEqual(checked.manifest);
    expect(loaded.text(checked.manifest.entry!)).toBe(
      checked.text(checked.manifest.entry!),
    );
    const { operations, configSchema } = checked.manifest;
    const paths = Object.values(operations).flatMap((op) => [
      op.input,
      op.output,
    ]);
    if (configSchema !== undefined) paths.push(configSchema);
    for (const path of paths) {
      expect(loaded.resolvedSchema(path)).toEqual(checked.resolvedSchema(path));
      expect(loaded.mcpSchema(path)).toEqual(checked.mcpSchema(path));
      for (const value of [{}, { unexpected: 1 }, [], null, "text"])
        expect(loaded.problems(path, value, true)).toEqual(
          checked.problems(path, value, true),
        );
    }
  },
);

test("a missing entry file is still refused when packed metadata exists", () => {
  const { blocks, folder, manifest } = copyOfServe("packed-missing-entry");
  const { digests, packed } = packShippedBlocks(blocks);
  const packedPath = join(blocks, "packed.json");
  writeFileSync(packedPath, JSON.stringify(packed));
  const map = readPackedBlocks(pathToFileURL(packedPath));
  rmSync(join(folder, manifest.entry!));
  expect(() =>
    captureShippedBlock(folder, blockCapture, undefined, map, new Set(digests)),
  ).toThrow();
});

test("a modified entry file falls back to full capture from disk", () => {
  const { blocks, folder, manifest, input } = copyOfServe(
    "packed-changed-entry",
  );
  const { digests, packed } = packShippedBlocks(blocks);
  const checked = new Set(digests);
  const packedPath = join(blocks, "packed.json");
  writeFileSync(packedPath, JSON.stringify(packed));
  const map = readPackedBlocks(pathToFileURL(packedPath));
  const entry = map.get(folder)!;
  const entryPath = join(folder, manifest.entry!);
  writeFileSync(entryPath, readFileSync(entryPath, "utf8") + "\n");
  expect(
    capturePackedBlock(folder, entry, blockCapture, undefined, checked),
  ).toBeUndefined();
  const recaptured = captureShippedBlock(
    folder,
    blockCapture,
    undefined,
    map,
    checked,
  );
  expect(recaptured.digest).not.toBe(entry.digest);
  writeFileSync(input, '{ "type": "object", "surprise": true }');
  expect(() =>
    captureShippedBlock(folder, blockCapture, undefined, map, checked),
  ).toThrow();
});

test.each([
  ["a relaxed schema", "{}"],
  ["broken JSON", '{ "type": '],
])(
  "packed metadata altered with %s falls back to the intact disk files",
  (name, replacement) => {
    const { blocks, folder, manifest } = copyOfServe(`packed-altered-${name}`);
    const { digests, packed } = packShippedBlocks(blocks);
    const checked = new Set(digests);
    const schemaPath = Object.values(manifest.operations)[0]!.input;
    const valid = packed.blocks.serve!;
    const altered: PackedBlock = {
      ...valid,
      files: { ...valid.files, [schemaPath]: replacement },
    };
    expect(
      capturePackedBlock(folder, altered, blockCapture, undefined, checked),
    ).toBeUndefined();
    expect(
      capturePackedBlock(folder, valid, blockCapture, undefined, new Set()),
    ).toBeUndefined();
    const map = new Map([[folder, altered]]);
    const expected = captureBlock(folder, blockCapture);
    const recovered = captureShippedBlock(
      folder,
      blockCapture,
      undefined,
      map,
      checked,
    );
    expect(recovered.digest).toBe(expected.digest);
    expect(recovered.resolvedSchema(schemaPath)).toEqual(
      expected.resolvedSchema(schemaPath),
    );
  },
);

test("a modified manifest on disk falls back and is refused", () => {
  const { blocks, folder, manifest } = copyOfServe("packed-changed-manifest");
  const { digests, packed } = packShippedBlocks(blocks);
  const checked = new Set(digests);
  const map = new Map([[folder, packed.blocks.serve!]]);
  writeFileSync(
    join(folder, "forge.block.json"),
    JSON.stringify({ ...manifest, surprise: true }),
  );
  expect(
    capturePackedBlock(
      folder,
      packed.blocks.serve!,
      blockCapture,
      undefined,
      checked,
    ),
  ).toBeUndefined();
  expect(() =>
    captureShippedBlock(folder, blockCapture, undefined, map, checked),
  ).toThrow();
});

test.each([
  ["absent", undefined],
  ["cut short", '{"schemaVersion":1'],
  ["wrong version", '{"schemaVersion":2,"blocks":{}}'],
  ["non-object blocks", '{"schemaVersion":1,"blocks":[]}'],
  [
    "traversal block name",
    '{"schemaVersion":1,"blocks":{"../serve":{"digest":"a","files":{}}}}',
  ],
  [
    "non-string file entry",
    '{"schemaVersion":1,"blocks":{"serve":{"digest":"a","files":{"a.json":1}}}}',
  ],
])("a packed file that is %s proves nothing", (name, content) => {
  const file = join(base, `packed-${name}.json`);
  if (content !== undefined) writeFileSync(file, content);
  expect(readPackedBlocks(pathToFileURL(file)).size).toBe(0);
});

test("packed metadata that exhausts the byte budget falls back to the intact disk files", () => {
  const { blocks, folder, manifest } = copyOfServe("packed-budget-exhausted");
  const { digests, packed } = packShippedBlocks(blocks);
  const checked = new Set(digests);
  const valid = packed.blocks.serve!;
  const schemaPath = Object.values(manifest.operations)[0]!.input;
  const manifestBytes = readFileSync(
    join(folder, "forge.block.json"),
  ).byteLength;
  const entryBytes = readFileSync(join(folder, manifest.entry!)).byteLength;
  const packedBytes = Object.values(valid.files).reduce(
    (sum, text) => sum + Buffer.byteLength(text),
    0,
  );
  const totalBytes = manifestBytes + entryBytes + packedBytes;
  const maxBytes = totalBytes + 64;
  const padded: PackedBlock = {
    ...valid,
    files: {
      ...valid.files,
      [schemaPath]: valid.files[schemaPath]! + " ".repeat(maxBytes),
    },
  };
  const limits = { ...DEFAULT_CAPTURE_LIMITS, maxBytes };
  expect(
    capturePackedBlock(folder, padded, blockCapture, limits, checked),
  ).toBeUndefined();
  const recovered = captureShippedBlock(
    folder,
    blockCapture,
    limits,
    new Map([[folder, padded]]),
    checked,
  );
  expect(recovered.digest).toBe(valid.digest);
  const tooSmall = {
    ...DEFAULT_CAPTURE_LIMITS,
    maxBytes: totalBytes - 1,
  };
  expect(() =>
    captureShippedBlock(
      folder,
      blockCapture,
      tooSmall,
      new Map([[folder, valid]]),
      checked,
    ),
  ).toThrow(/maxBytes/);
});

test("malformed packed block entries fail closed and fall back", () => {
  const { blocks, folder } = copyOfServe("packed-malformed");
  const { digests, packed } = packShippedBlocks(blocks);
  const checked = new Set(digests);
  const valid = packed.blocks.serve!;
  const cases: PackedBlock[] = [
    { ...valid, files: {} },
    { ...valid, files: { ...valid.files, "block.json": "{}" } },
  ];
  for (const broken of cases)
    expect(
      capturePackedBlock(folder, broken, blockCapture, undefined, checked),
    ).toBeUndefined();
});
