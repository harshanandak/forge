import { posix } from "node:path";
import { expect, test } from "bun:test";
import { importsOf } from "./lib/imports.ts";
import {
  CODE_FILE,
  format,
  listRepoFiles,
  readRepoFiles,
  type SourceFile,
  type Violation,
} from "./lib/repo.ts";

const RULE = "v3-evidence-storage-neutral";
const ROOT = "cloud/src/v3-evidence.ts";
const EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"] as const;
const BANNED = [
  /^src\/registration\.ts$/,
  /^cloud\/src\/issue-[^/]+\.ts$/,
  /^cloud\/src\/command-write\.ts$/,
  /^cloud\/src\/receipt-admission\.ts$/,
  /^cloud\/src\/evidence-receipts\.ts$/,
  /^src\/ports\/store\.ts$/,
  /^src\/core\/state\//,
] as const;
const BANNED_TOKENS = ["StateOwner", "SqlDatabase"] as const;

function resolveRelative(
  from: string,
  specifier: string,
  paths: ReadonlySet<string>,
): string | undefined {
  const base = posix.normalize(posix.join(posix.dirname(from), specifier));
  const candidates = [base];
  if (!/\.[^/]+$/.test(base)) {
    for (const extension of EXTENSIONS) candidates.push(`${base}${extension}`);
    for (const extension of EXTENSIONS)
      candidates.push(`${base}/index${extension}`);
  }
  return candidates.find((candidate) => paths.has(candidate));
}

function closureOf(
  files: readonly SourceFile[],
  roots: readonly string[],
): ReadonlyMap<string, readonly string[]> {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const paths = new Set(files.map((file) => file.path));
  const chains = new Map<string, readonly string[]>();
  const visit = (path: string, chain: readonly string[]): void => {
    if (chains.has(path)) return;
    chains.set(path, chain);
    const file = byPath.get(path);
    if (file === undefined) return;
    for (const specifier of importsOf(file)) {
      if (!specifier.startsWith(".")) continue;
      const target = resolveRelative(path, specifier, paths);
      if (target !== undefined) visit(target, [...chain, target]);
    }
  };
  for (const root of [...roots].sort()) visit(root, [root]);
  return chains;
}

function violations(
  files: readonly SourceFile[],
  roots: readonly string[],
): Violation[] {
  const chains = closureOf(files, roots);
  const byPath = new Map(files.map((file) => [file.path, file]));
  const found: Violation[] = [];
  for (const [path, chain] of [...chains].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (BANNED.some((pattern) => pattern.test(path)))
      found.push({
        rule: RULE,
        file: path,
        message: `forbidden module is in the v3 evidence closure; chain: ${chain.join(" -> ")}`,
      });
    const file = byPath.get(path);
    if (file === undefined) continue;
    for (const token of BANNED_TOKENS)
      if (new RegExp(`\\b${token}\\b`).test(file.text))
        found.push({
          rule: RULE,
          file: path,
          message: `${token} is a v2 storage type and cannot be in the v3 evidence closure; chain: ${chain.join(" -> ")}`,
        });
  }
  return found;
}

test("the v3 evidence module's import closure reaches no v2 storage module", () => {
  const paths = listRepoFiles();
  const files = readRepoFiles(paths.filter((path) => CODE_FILE.test(path)));
  const chains = closureOf(files, [ROOT]);
  expect(chains.has("cloud/src/merge-evidence.ts")).toBe(true);
  expect(chains.has("cloud/src/github-evidence.ts")).toBe(true);
  expect(chains.has("src/core/config/pointer.ts")).toBe(true);
  expect(format(violations(files, [ROOT]))).toEqual([]);
}, 30_000);

for (const [name, path] of [
  ["an issue module", "cloud/src/issue-read.ts"],
  ["the write coordinator", "cloud/src/command-write.ts"],
  ["the receipt admission coordinator", "cloud/src/receipt-admission.ts"],
  ["the evidence receipt store", "cloud/src/evidence-receipts.ts"],
  ["the SQL store port", "src/ports/store.ts"],
  ["block registration", "src/registration.ts"],
  ["the state owner", "src/core/state/index.ts"],
] as const) {
  test(`the storage-neutral guard refuses ${name}`, () => {
    const relative = posix.relative(posix.dirname(ROOT), path);
    const specifier = relative.startsWith(".") ? relative : `./${relative}`;
    const found = violations(
      [
        {
          path: ROOT,
          text: `import { value } from "${specifier}";\nexport const root = value;\n`,
        },
        { path, text: "export const value = 1;\n" },
      ],
      [ROOT],
    );
    expect(found).toHaveLength(1);
    expect(found[0]?.file).toBe(path);
    expect(found[0]?.message).toContain(`chain: ${ROOT} -> ${path}`);
  }, 30_000);
}
