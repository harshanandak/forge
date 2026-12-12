import { expect, test } from "bun:test";
import { listRepoFiles, readRepoFiles } from "./lib/repo.ts";

function shorthandNouns(
  files: readonly { path: string; text: string }[],
): string[] {
  const nouns = new Set<string>();
  for (const file of files) {
    if (!/^src\/blocks\/[^/]+\/forge\.block\.json$/.test(file.path)) continue;
    const manifest = JSON.parse(file.text) as {
      operations?: Record<string, { shorthand?: boolean }>;
    };
    for (const [op, declaration] of Object.entries(manifest.operations ?? {}))
      if (declaration.shorthand === true) nouns.add(op.split(".")[0]!);
  }
  return [...nouns].sort();
}

function findSurfaceLiterals(
  files: readonly { path: string; text: string }[],
  nouns: readonly string[],
): string[] {
  const hits: string[] = [];
  for (const file of files) {
    if (!file.path.startsWith("src/surface/") || !file.path.endsWith(".ts"))
      continue;
    file.text.split("\n").forEach((line, index) => {
      for (const noun of nouns) {
        const literal = new RegExp(`["'\`]${noun}(?:\\.|["'\`])`);
        if (literal.test(line))
          hits.push(`${file.path}:${index + 1}: ${line.trim()}`);
      }
    });
  }
  return hits;
}

test("generic surface names no shorthand block noun", () => {
  const files = readRepoFiles(listRepoFiles());
  const nouns = shorthandNouns(files);
  expect(nouns).toEqual(["report"]);
  expect(findSurfaceLiterals(files, nouns)).toEqual([]);
}, 30_000);

test("the guard rejects a hard-coded shorthand noun in the surface", () => {
  const planted = [
    {
      path: "src/surface/cli.ts",
      text: 'if (first === "report") op = verb;\nif (op === "report.create") run();\n',
    },
  ];
  expect(findSurfaceLiterals(planted, ["report"])).toHaveLength(2);
  const clean = [
    {
      path: "src/surface/cli.ts",
      text: "if (command.declaration.shorthand === true) op = command.op;\n",
    },
  ];
  expect(findSurfaceLiterals(clean, ["report"])).toEqual([]);
}, 30_000);
