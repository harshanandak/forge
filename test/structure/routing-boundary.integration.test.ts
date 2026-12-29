import { expect, test } from "bun:test";
import { posix } from "node:path";
import { importsOf } from "./lib/imports.ts";
import { CODE_FILE, listRepoFiles, readRepoFiles } from "./lib/repo.ts";

const routing = "src/blocks/routing/";

function forbiddenImports(root: string, forbidden: (path: string) => boolean) {
  const paths = listRepoFiles().filter(
    (path) => path.startsWith(root) && CODE_FILE.test(path),
  );
  expect(paths.length).toBeGreaterThan(0);
  return readRepoFiles(paths).flatMap((file) =>
    importsOf(file)
      .filter((specifier) =>
        forbidden(posix.join(posix.dirname(file.path), specifier)),
      )
      .map((specifier) => `${file.path} imports ${specifier}`),
  );
}

test("routing imports no other block", () => {
  expect(
    forbiddenImports(
      routing,
      (path) => path.startsWith("src/blocks/") && !path.startsWith(routing),
    ),
  ).toEqual([]);
}, 5000);

test("core does not import routing", () => {
  expect(
    forbiddenImports("src/core/", (path) => path.startsWith(routing)),
  ).toEqual([]);
}, 5000);
