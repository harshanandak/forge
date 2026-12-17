import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeFileCapture } from "../../../src/adapters/node-runtime/capture.ts";

setDefaultTimeout(30_000);

const base = mkdtempSync(join(tmpdir(), "shipped-capture-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const root = join(base, "block");
mkdirSync(join(root, "schemas"), { recursive: true });
writeFileSync(join(root, "schemas/in.json"), "{}");
writeFileSync(join(base, "outside.json"), "{}");

let resolved = 0;
const capture = createNodeFileCapture(undefined, (path) => {
  resolved += 1;
  return path;
});

test("a block shipped in the Forge package reads without resolving each path", () => {
  const shipped = capture.open(root, true).value;
  expect(Buffer.from(shipped.read("schemas/in.json", 2)).toString()).toBe("{}");
  expect(resolved).toBe(0);
  capture.open(root).value.read("schemas/in.json", 2);
  expect(resolved).toBeGreaterThan(0);
});

test.each([
  ["a file over the limit", "schemas/in.json", 1, "LIMIT_EXCEEDED"],
  ["a path that climbs out", "../outside.json", 9, "INPUT_INVALID"],
  ["an absolute path", join(base, "outside.json"), 9, "INPUT_INVALID"],
])("a shipped block still refuses %s", (_, name, limit, code) => {
  const shipped = capture.open(root, true).value;
  let refused: unknown;
  try {
    shipped.read(name, limit);
  } catch (error) {
    refused = error;
  }
  expect(refused).toMatchObject({ error: { code } });
});
