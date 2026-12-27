import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { repoRoot } from "./lib/repo.ts";

type PinList = readonly Pin[] | ((platform: string) => readonly Pin[]);
interface Pin {
  readonly file: string;
  readonly from: string;
  readonly to: string;
  readonly also?: { readonly from: string; readonly to: string };
}

const flat = (text: string) => text.replace(/\s+/g, " ");
const exact = (text: string) => text;
const matchingUsedByEachPackedTest: Record<string, typeof exact> = {
  "test/integration/counterfactuals.ts": exact,
  "test/node-fixtures/assembly-providers/counterfactuals.ts": exact,
  "test/node-fixtures/async-handlers/counterfactuals.ts": exact,
  "test/node-fixtures/check/counterfactuals.ts": exact,
  "test/node-fixtures/memory/counterfactuals.ts": flat,
  "test/node-fixtures/state/counterfactuals.ts": flat,
  "test/node-fixtures/work/counterfactuals.ts": exact,
};

function missingPins(
  pins: readonly Pin[],
  compiled: (file: string) => string,
  read = exact,
): string[] {
  return pins.flatMap(({ file, from, to, also }) => {
    const text = compiled(file);
    if (!read(text).includes(read(from))) return [`${file}: ${from}`];
    return also && !read(text.replace(from, to)).includes(read(also.from))
      ? [`${file}: ${also.from}`]
      : [];
  });
}

async function pinnedLists(): Promise<Map<string, readonly Pin[]>> {
  const lists = new Map<string, readonly Pin[]>();
  const files = new Bun.Glob("test/**/counterfactuals.ts").scanSync(repoRoot);
  for (const file of files) {
    const module = (await import(resolve(repoRoot, file))) as Record<
      string,
      PinList
    >;
    const pins = Object.entries(module)
      .filter(([name]) => /(counterfactuals|mutations)$/i.test(name))
      .flatMap(([, list]) =>
        typeof list === "function"
          ? ["win32", "linux"].flatMap((platform) => list(platform))
          : list,
      );
    if (pins.length > 0) lists.set(file.replaceAll("\\", "/"), pins);
  }
  return lists;
}

test("every line a packed proof breaks still exists in the compiled source", async () => {
  const out = mkdtempSync(join(tmpdir(), "forge-pins-"));
  try {
    execFileSync(
      process.execPath,
      [
        resolve(repoRoot, "node_modules/typescript/bin/tsc"),
        ...["-p", "tsconfig.build.json", "--noCheck", "--outDir", out],
      ],
      { cwd: repoRoot, windowsHide: true, timeout: 25_000 },
    );
    const lists = await pinnedLists();
    expect([...lists.keys()].sort()).toEqual(
      Object.keys(matchingUsedByEachPackedTest),
    );
    for (const [list, pins] of lists) {
      expect(
        missingPins(
          pins,
          (file) =>
            readFileSync(
              join(
                /\.c?js$/.test(file) ? out : repoRoot,
                /^(bin|src)\//.test(file) ? file : `src/${file}`,
              ),
              "utf8",
            ),
          matchingUsedByEachPackedTest[list],
        ),
        list,
      ).toEqual([]);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}, 30_000);

test("a removed line is reported with its file, in the first or second edit", () => {
  const pin = { file: "a.js", from: "keep();", to: "void 0;" };
  const compiled = () => "keep();\nlast();\n";
  expect(missingPins([pin], compiled)).toEqual([]);
  expect(missingPins([{ ...pin, from: "gone();" }], compiled)).toEqual([
    "a.js: gone();",
  ]);
  expect(
    missingPins([{ ...pin, also: { from: "gone();", to: "" } }], compiled),
  ).toEqual(["a.js: gone();"]);
  const wrapped = [{ ...pin, from: "keep(); last();" }];
  expect(missingPins(wrapped, compiled)).toHaveLength(1);
  expect(missingPins(wrapped, compiled, flat)).toEqual([]);
}, 5000);
