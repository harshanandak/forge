import { expect, test } from "bun:test";
import { windowsRisk } from "../../tools/ci/windows-risk.ts";
import { listRepoFiles, readTextFile } from "./lib/repo.ts";

const exceptions = [
  "src/assembly/index.ts",
  "src/assembly/docs.json",
  "src/blocks/check/docs.json",
  "src/blocks/work/docs.json",
];

test("platform and SQLite source changes select Windows", () => {
  const marker =
    /win32|node:sqlite|bun:sqlite|child_process|icacls|powershell/i;
  const marked = new Set(
    listRepoFiles().filter(
      (path) =>
        /^(?:src|cloud\/src|bin)\//.test(path) &&
        !path.endsWith(".md") &&
        marker.test(readTextFile(path) ?? ""),
    ),
  );
  expect(exceptions.filter((path) => !marked.has(path))).toEqual([]);
  const missed = [...marked].filter(
    (path) => !exceptions.includes(path) && !windowsRisk([path], []).windows,
  );
  expect(missed).toEqual([]);
}, 30_000);
