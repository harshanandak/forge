import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { leftOut, sourceScans } from "../../tools/workflows/source-scans.ts";
import {
  listRepoFiles,
  readRepoFiles,
  type SourceFile,
  TEST_FILE,
} from "./lib/repo.ts";

const SCAN = /\b(?:listRepoFiles|readRepoFiles|scanSync)\(/;

function unlisted(files: readonly SourceFile[]): string[] {
  const known = new Set([...sourceScans(), ...Object.keys(leftOut)]);
  return files
    .filter(({ path, text }) => SCAN.test(text) && !known.has(path))
    .map(({ path }) => path);
}

test("every test that lists source files runs before a push or says why not", () => {
  const tests = listRepoFiles().filter(
    (path) => path.startsWith("test/") && TEST_FILE.test(path),
  );
  expect(unlisted(readRepoFiles(tests))).toEqual([]);
}, 30_000);

test("the guard reports a new scanning test and ignores an ordinary one", () => {
  const path = "test/blocks/new.test.ts";
  for (const text of [
    "for (const file of listRepoFiles()) check(file);",
    'new Bun.Glob("src/**/*.ts").scanSync(".");',
  ])
    expect(unlisted([{ path, text }])).toEqual([path]);
  expect(unlisted([{ path, text: "readdirSync(temp);" }])).toEqual([]);
}, 1000);

test("every listed or left-out test exists", () => {
  const paths = [...sourceScans(), ...Object.keys(leftOut)];
  expect(paths.filter((path) => !existsSync(path))).toEqual([]);
}, 1000);
