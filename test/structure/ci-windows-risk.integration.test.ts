import { expect, test } from "bun:test";
import { windowsRisk } from "../../tools/ci/windows-risk.ts";
import { listRepoFiles, readTextFile } from "./lib/repo.ts";

test("platform and SQLite source changes select Windows", () => {
  const marker =
    /win32|node:sqlite|bun:sqlite|child_process|icacls|powershell/i;
  const missed = listRepoFiles().filter(
    (path) =>
      /^(?:src|cloud\/src|bin)\//.test(path) &&
      !windowsRisk([path], []).windows &&
      marker.test(readTextFile(path) ?? ""),
  );
  expect(missed).toEqual([]);
}, 30_000);
