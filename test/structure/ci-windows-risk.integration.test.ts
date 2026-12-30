import { expect, test } from "bun:test";
import { windowsRisk } from "../../tools/ci/windows-risk.ts";
import { listRepoFiles, readTextFile } from "./lib/repo.ts";

const generatedHelpExamples = [
  "src/assembly/docs.json",
  "src/blocks/check/docs.json",
  "src/blocks/work/docs.json",
];
const benchmarkHarnesses = [
  "tools/bench/cli-speed.ts",
  "tools/bench/footprint.ts",
  "tools/bench/hot-vs-git.ts",
  "tools/bench/mcp-stdio.mjs",
  "tools/bench/warm-engine.mjs",
];

test("platform, process, SQLite and Windows-only cases select Windows", () => {
  const marker =
    /win32|windowsHide|cmd\.exe|node:sqlite|bun:sqlite|better-sqlite3|child_process|icacls|powershell|\b(?:spawn|execFile)(?:Sync)?\s*\(|new Database(?:Sync)?\s*\(|verify\(null,|createHmac|timingSafeEqual|subtle\.(?:verify|sign)\(/i;
  const windowsCase =
    /^\s*(?:test|describe)?\.(?:skipIf\((?:!windows|[^)\n]*platform\s*!==\s*["']win32["'])|if\(process\.platform\s*===\s*["']win32["'])|platform === "win32" \? test : test\.skip/m;
  const uncovered = listRepoFiles().filter((path) => {
    if (path.endsWith(".md") || windowsRisk([path], []).windows) return false;
    const pattern = /^(?:src|cloud\/src|bin|tools|team|templates)\//.test(path)
      ? marker
      : path.startsWith("test/") && path.endsWith(".test.ts")
        ? windowsCase
        : undefined;
    return pattern?.test(readTextFile(path) ?? "");
  });
  expect(uncovered.sort()).toEqual(
    [...generatedHelpExamples, ...benchmarkHarnesses].sort(),
  );
}, 30_000);
