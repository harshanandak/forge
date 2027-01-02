import { comparisonBase } from "../../tools/checks/comparison-base.ts";
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { parse } from "yaml";
import { blockImports, importEdges, importsOf } from "./lib/imports.ts";
import {
  CODE_FILE,
  listRepoFiles,
  readRepoFiles,
  repoRoot,
} from "./lib/repo.ts";
import inventory from "./block-imports.json" with { type: "json" };

function git(...args: string[]) {
  return execFileSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

function mergeBase() {
  try {
    return git("merge-base", "HEAD", comparisonBase({ cwd: repoRoot })).trim();
  } catch (cause) {
    throw new Error(
      "Block import guard needs the merge base of HEAD and the comparison branch. Fetch the branch and its history.",
      { cause },
    );
  }
}

function source(path: string) {
  return (
    /^(src|cloud|tools|shared)\//.test(path) &&
    !path.startsWith("src/blocks/") &&
    CODE_FILE.test(path)
  );
}

type Counts = ReturnType<typeof blockImports>;
function growth(actual: Counts, base: Counts) {
  function totals(files: Counts) {
    const counts = new Map<string, number>();
    for (const row of Object.values(files))
      for (const [block, count] of Object.entries(row))
        counts.set(block, (counts.get(block) ?? 0) + count);
    return counts;
  }
  const previous = totals(base);
  return [...totals(actual)]
    .filter(([block, count]) => count > (previous.get(block) ?? 0))
    .map(([block, count]) => block + " imported " + count + " times");
}

test("moving an import preserves only its own block budget", async () => {
  const files = [
    { path: "src/assembly/a.ts", text: 'import "../blocks/check/a.ts";' },
    { path: "src/registration.ts", text: 'import "./blocks/check/b.ts";' },
  ];
  const edges = await importEdges(files);
  const base = blockImports(edges(files.slice(0, 1)));
  expect(growth(blockImports(edges(files.slice(1))), base)).toEqual([]);
  expect(growth(blockImports(edges(files)), base)).toHaveLength(1);
  expect(growth(base, { old: { other: 1 } })).toHaveLength(1);
}, 5000);

test("tools and cloud scripts count block imports but ignore path lists", async () => {
  const files = [
    {
      path: "tools/a.ts",
      text: 'import type { A } from "../src/blocks/work/a.ts";',
    },
    {
      path: "cloud/scripts/a.mjs",
      text: 'await import("../../src/blocks/check/a.ts");',
    },
    {
      path: "tools/list.ts",
      text: 'const paths = ["../src/blocks/work/a.ts"];',
    },
  ].filter(({ path }) => source(path));
  const edges = await importEdges(files);
  expect(blockImports(edges(files))).toEqual({
    "tools/a.ts": { work: 1 },
    "cloud/scripts/a.mjs": { check: 1 },
  });
}, 5000);

function fixture(name: string) {
  return readFileSync(
    new URL("./fixtures/block-imports/" + name + ".txt", import.meta.url),
    "utf8",
  );
}

async function parseCurrent() {
  const files = readRepoFiles(listRepoFiles().filter(source));
  const path = "src/core/planted.ts";
  const planted = [
    { path, text: fixture("forms") },
    { path: "src/shared/index.ts", text: fixture("shared") },
  ];
  const computed = { path, text: fixture("computed") };
  const edges = await importEdges([...files, ...planted, computed]);
  const current = edges(files);
  return {
    current,
    observed: blockImports(current),
    edges,
    planted,
    computed,
    path,
  };
}

let cached: ReturnType<typeof parseCurrent> | undefined;
function currentImports() {
  return (cached ??= parseCurrent());
}

function blocksImportingSrc(files: readonly { path: string; text: string }[]) {
  return files.flatMap((file) =>
    importsOf(file).flatMap((specifier) => {
      const normalized = specifier.replaceAll("\\", "/");
      const target = normalized.startsWith(".")
        ? posix.join(posix.dirname(file.path.replaceAll("\\", "/")), normalized)
        : posix.normalize(normalized);
      return target === "src" || target.startsWith("src/")
        ? [`${file.path} -> ${specifier}`]
        : [];
    }),
  );
}

test("blocks never import from src and core never imports from blocks", async () => {
  const blockFiles = readRepoFiles(
    listRepoFiles().filter(
      (path) => path.startsWith("blocks/") && CODE_FILE.test(path),
    ),
  );
  expect(blocksImportingSrc(blockFiles)).toEqual([]);
  expect(
    blocksImportingSrc([
      {
        path: "blocks/sample/entry.cts",
        text: 'require("../../src/contract/rooted-paths.ts");',
      },
    ]),
  ).toHaveLength(1);
  const planted = [
    { path: "src/core/bad.ts", text: 'import "../../blocks/agent/entry.cts";' },
  ];
  const edges = await importEdges(planted);
  expect(blockImports(edges(planted))).toEqual({
    "src/core/bad.ts": { agent: 1 },
  });
}, 30_000);

test("block imports match the inventory", async () => {
  const { observed, edges, planted, computed, path } = await currentImports();
  const actual = blockImports(edges(planted));
  expect(actual).toEqual({
    [path]: { static: 1, types: 1, json: 1, dynamic: 2, asset: 1, hidden: 1 },
  });
  expect(growth(actual, { [path]: { dynamic: 1 } })).toHaveLength(6);
  expect(growth({}, actual)).toEqual([]);
  expect(() => edges([computed])).toThrow("unreadable loader");
  expect(
    Object.keys(observed).filter((path) => /^src\/(core|surface)\//.test(path)),
  ).toEqual([]);
  expect(observed).toEqual(inventory);
}, 30_000);

test.skipIf(git("rev-parse", "--is-shallow-repository").trim() === "true")(
  "block imports never grow from the merge base",
  async () => {
    const base = mergeBase();
    const { current, observed } = await currentImports();
    const previous = new Set(
      git("ls-tree", "-r", "--name-only", "-z", base)
        .split("\0")
        .filter(source),
    );
    const changed = new Set(
      git("diff", "--no-renames", "--name-only", "-z", base, "--").split("\0"),
    );
    const baseEdges = new Map(current);
    for (const path of current.keys()) {
      if (!previous.has(path) || changed.has(path)) baseEdges.delete(path);
    }
    const originals = [...previous]
      .filter((path) => !baseEdges.has(path))
      .map((path) => ({ path, text: git("show", base + ":" + path) }));
    if (originals.length) {
      const edges = await importEdges(originals);
      for (const [path, refs] of edges(originals)) baseEdges.set(path, refs);
    }
    expect(growth(observed, blockImports(baseEdges))).toEqual([]);
  },
  30_000,
);

test("CI requires the structure suite with full history", () => {
  const workflow = new URL("../../.github/workflows/ci.yml", import.meta.url);
  const { jobs } = parse(readFileSync(workflow, "utf8"), {
    maxAliasCount: 200,
  }) as {
    jobs: {
      structure: {
        steps: {
          uses?: string;
          with?: { "fetch-depth"?: number };
          run?: string;
        }[];
      };
      "ci-gate": { needs: string[] };
    };
  };
  const { steps } = jobs.structure;
  const checkout = steps.find((step) =>
    step.uses?.startsWith("actions/checkout@"),
  );
  expect(checkout?.with?.["fetch-depth"]).toBe(0);
  expect(
    steps.some((step) =>
      /^bun run test:structure(?:\s|$)/m.test(step.run ?? ""),
    ),
  ).toBe(true);
  expect(jobs["ci-gate"].needs).toContain("structure");
}, 5000);
