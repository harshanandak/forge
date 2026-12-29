import { expect, setDefaultTimeout, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeFileCapture } from "../../src/adapters/node-runtime/capture.ts";
import { projectCapture } from "../../src/assembly/capture.ts";
import { createAssembly, localContext } from "../../src/assembly/index.ts";

setDefaultTimeout(30_000);

const SECRET = "file-contents-stay-private";
async function project(run: (root: string, block: string) => unknown) {
  const dir = mkdtempSync(join(tmpdir(), "forge-capture-refusal-"));
  const root = join(dir, "project");
  const block = join(root, "blocks", "mine");
  try {
    mkdirSync(join(root, ".forge"), { recursive: true });
    mkdirSync(block, { recursive: true });
    await run(root, block);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
function refusalOf(run: () => unknown) {
  try {
    run();
  } catch (error) {
    return (error as { error: { code: string; message: string } }).error;
  }
  throw new Error("The read was not refused");
}

test("block check and config show name the folder that stands where a block manifest should be", () =>
  project(async (root, block) => {
    mkdirSync(join(block, "block.json"));
    writeFileSync(
      join(root, ".forge", "config.yaml"),
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: { mine: { source: { path: "./blocks/mine" } } },
      }),
    );
    const assembly = await createAssembly({
      root,
      deviceRoot: join(root, "..", "device"),
      providers: { env: {} },
    });
    try {
      for (const [op, input] of [
        ["block.check", { path: "./blocks/mine" }],
        ["config.show", {}],
      ] as const)
        expect(
          await assembly.catalog.invoke({
            schemaVersion: "forge.invocation/1",
            requestId: op,
            op,
            input,
            caller: "human",
            context: localContext(assembly, { kind: "human", id: "test" }),
          }),
        ).toMatchObject({
          error: {
            code: "INPUT_INVALID",
            message:
              'Block file "blocks/mine/block.json" cannot be read: blocks may hold only regular files. Check that no folder or device has its name.',
          },
        });
    } finally {
      await assembly.close();
    }
  }));

test("a capture without a display name shows only the folder's own name", () =>
  project((_, block) => {
    writeFileSync(join(block, "entry"), SECRET);
    const capture = createNodeFileCapture();
    const messages = [
      refusalOf(() => capture.open(block).value.read("entry", 3)),
      refusalOf(() => capture.open(join(block, "entry"))),
    ].map(({ message }) => message);
    expect(messages[0]).toStartWith('Block file "mine/entry" is too large');
    expect(messages[1]).toStartWith('Block folder "entry" is not a folder');
  }));

test("a block file that leaves its folder, is too large or sits under a file is named from the project root", () =>
  project((root, block) => {
    mkdirSync(join(root, "elsewhere"));
    writeFileSync(join(root, "elsewhere", "entry"), SECRET);
    writeFileSync(join(block, "entry"), SECRET);
    symlinkSync(join(root, "elsewhere"), join(block, "linked"), "junction");
    const files = projectCapture(root).open(block).value;
    const refusals = [
      refusalOf(() => files.read("linked/entry", 100)),
      refusalOf(() => files.read("entry", 3)),
      refusalOf(() => projectCapture(root).open(join(block, "entry"))),
    ];
    expect(refusals).toMatchObject([
      {
        code: "INPUT_INVALID",
        message: expect.stringMatching(
          /^Block file "blocks\/mine\/linked\/entry" is outside its block folder\. Check /,
        ) as string,
      },
      {
        code: "LIMIT_EXCEEDED",
        message: expect.stringMatching(
          /^Block file "blocks\/mine\/entry" is too large: 26 bytes, over the maxBytes 3 left for the block\. Check /,
        ) as string,
      },
      {
        code: "INPUT_INVALID",
        message: expect.stringMatching(
          /^Block folder "blocks\/mine\/entry" is not a folder\. Check /,
        ) as string,
      },
    ]);
    expect(JSON.stringify(refusals)).not.toContain(SECRET);
  }));

test("a block at the project root or outside the project never shows a full path", () =>
  project((root, block) => {
    writeFileSync(join(block, "entry"), SECRET);
    for (const [from, shown] of [
      [block, "./entry"],
      [join(root, ".forge"), "mine/entry"],
    ] as const) {
      const files = projectCapture(from).open(block).value;
      const { message } = refusalOf(() => files.read("entry", 3));
      expect(message).toStartWith(`Block file "${shown}" is too large`);
    }
  }));

test("a block file that changes while it is read is named with what to check", () =>
  project((_root, block) => {
    writeFileSync(join(block, "entry"), "one");
    const capture = createNodeFileCapture(() =>
      appendFileSync(join(block, "entry"), SECRET),
    );
    const files = capture.open(block, false, "blocks/mine").value;
    const refused = refusalOf(() => files.read("entry", 100));
    expect(refused.code).toBe("INPUT_CONFLICT");
    expect(refused.message).toMatch(
      /^Block file "blocks\/mine\/entry" or its folder changed while it was read\. Check /,
    );
    expect(refused.message).not.toContain(SECRET);
  }));
