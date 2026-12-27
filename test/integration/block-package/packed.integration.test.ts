import { expect, test } from "bun:test";
import { appendFileSync, existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { runBlockPackage } from "../../../tools/check-block-package.ts";
import { packedConsumer } from "../packed-consumer.ts";

const root = resolve(import.meta.dirname, "../../..");
const forgeBin = (): string =>
  join(packedConsumer(), "node_modules/@southbrick/forge/dist/bin/forge.js");

test("the packed example block installs and runs, and a changed file needs a new admission", () => {
  let ran = false;
  runBlockPackage(join(root, "examples/hello-block"), forgeBin(), (block) => {
    ran = true;
    expect(block.result).toEqual({ message: "Hello, World!" });
    appendFileSync(join(block.installed, "index.cjs"), "\n");
    const checked = block.forge("block", "check", "@example/hello-block");
    const { digest } = checked.result as { digest: string };
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(digest).not.toBe(block.digest);
    const refused = block.forge("hello", "say", "--name", "World");
    expect(refused.error?.code).toBe("ADMISSION_REQUIRED");
  });
  expect(ran).toBe(true);
}, 90_000);

const blocks = join(root, "blocks");
for (const name of existsSync(blocks) ? readdirSync(blocks) : [])
  test(`the packed ${name} block installs and runs`, () => {
    runBlockPackage(join(blocks, name), forgeBin());
  }, 90_000);
