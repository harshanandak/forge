import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { blockImports, importEdges } from "./lib/imports.ts";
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
    return git("merge-base", "HEAD", "origin/main").trim();
  } catch (cause) {
    throw new Error(
      "Block import guard needs the merge base of HEAD and origin/main. Fetch origin/main and its history.",
      { cause },
    );
  }
}

function source(path: string) {
  return (
    /^(src|cloud\/src|shared)\//.test(path) &&
    !path.startsWith("src/blocks/") &&
    CODE_FILE.test(path)
  );
}

type Counts = ReturnType<typeof blockImports>;
function growth(actual: Counts, base: Counts) {
  return Object.entries(actual).flatMap(([file, row]) =>
    Object.entries(row)
      .filter(([block, count]) => count > (base[file]?.[block] ?? 0))
      .map(
        ([block, count]) => file + " imports " + block + " " + count + " times",
      ),
  );
}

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
    const baseline = blockImports(baseEdges);
    const registration = "cloud/src/hosted-registration.ts";
    if (!baseline[registration]) {
      baseline[registration] = {
        routing: Math.min(
          1,
          baseline["cloud/src/hosted-routing.ts"]?.routing ?? 0,
        ),
        report: baseline["cloud/src/mcp-feedback.ts"]?.report ?? 0,
      };
      delete baseline["cloud/src/hosted-routing.ts"];
      delete baseline["cloud/src/mcp-feedback.ts"];
    }
    expect(growth(observed, baseline)).toEqual([]);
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
