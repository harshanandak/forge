import { expect, test } from "bun:test";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PROJECT_ID_PATTERN } from "../../../src/assembly/project-manifest.ts";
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

test("a block that needs the project id gets one in the test project", () => {
  const block = mkdtempSync(join(tmpdir(), "forge-block-identity-"));
  try {
    cpSync(join(root, "examples/hello-block"), block, { recursive: true });
    const path = join(block, "forge.block.json");
    const manifest = JSON.parse(readFileSync(path, "utf8")) as {
      requires?: object[];
      operations: { "hello.say": { context: string; effects: string[] } };
    };
    manifest.requires = [{ slot: "state", interface: "forge.project-state@1" }];
    Object.assign(manifest.operations["hello.say"], {
      context: "project",
      effects: ["hello:write"],
    });
    writeFileSync(path, JSON.stringify(manifest));
    writeFileSync(
      join(block, "index.cjs"),
      'module.exports = { "hello.say": async ({ services }) => ({ message: (await services.state.project()).projectId }) };',
    );
    let result: unknown;
    runBlockPackage(block, forgeBin(), (installed) => {
      result = installed.result;
    });
    expect(result).toEqual({
      message: expect.stringMatching(PROJECT_ID_PATTERN) as string,
    });
  } finally {
    rmSync(block, { recursive: true, force: true });
  }
}, 90_000);

const blocks = join(root, "blocks");
for (const name of existsSync(blocks) ? readdirSync(blocks) : [])
  test(`the packed ${name} block installs and runs`, () => {
    runBlockPackage(join(blocks, name), forgeBin());
  }, 90_000);
