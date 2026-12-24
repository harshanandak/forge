import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const packedTest = /^test\/.*packed\.integration\.test\.ts$/;

const publishedInput =
  /^(?:bin|src|schemas|templates|examples\/hello-block)\/|^(?:docs\/writing-a-block\.md|LICENSE|CREDITS|README\.md)$/;
const neverPublished = /^(?:bin|src)\/.*\.(?:test\.ts|md)$/;
const packagingInput =
  /^(?:package\.json|bun\.lock|bunfig\.toml|tsconfig(?:\.build|\.serve-bridge)?\.json)$|^tools\/(?:gen|pack-smoke)\//;
const jobInput =
  /^\.github\/(?:workflows\/ci\.yml$|actions\/(?:bun-cache|journey-setup)\/)|^tools\/ci\/(?:change-scope|packed-scope|preserve-lint-runtime|ci-record)\.ts$/;
const referenceRoots = [
  "bin/no-comments.ts",
  "field-reports/src/contract.ts",
  "tools/build-assets.ts",
  "tools/bundle-cli.ts",
  "tools/bundle-work-primitives.ts",
  "tools/bundle-yaml.ts",
  "tools/check-shipped-blocks.ts",
  "tools/release/packed-manifest.ts",
];
const followed = /^(?:test|tools|field-reports)\//;
const quotedPath = /["'`]([^"'`\s$]+?)(\/\$\{[^`\n]*)?["'`]/g;

function isDirectory(path: string): boolean {
  return (
    statSync(join(root, path), { throwIfNoEntry: false })?.isDirectory() ===
    true
  );
}

let references: ReadonlySet<string> | undefined;

function referencedFiles(): ReadonlySet<string> {
  const packedTests = [
    ...new Bun.Glob("test/**/*packed.integration.test.ts").scanSync(root),
  ].map((path) => path.replaceAll("\\", "/"));
  const found = new Set([...referenceRoots, ...packedTests]);
  for (const file of found) {
    const path = join(root, file);
    if (!/\.[cm]?[jt]s$/.test(file) || !existsSync(path)) continue;
    const source = readFileSync(path, "utf8");
    for (const [, name = "", variable] of source.matchAll(quotedPath))
      for (const target of [
        posix.join(posix.dirname(file), name),
        posix.normalize(name),
      ]) {
        if (!followed.test(target)) continue;
        if (!variable && /\.\w+$/.test(name)) found.add(target);
        else if (
          (variable || name.includes("/")) &&
          !/[./]$/.test(name) &&
          isDirectory(target)
        )
          for (const entry of readdirSync(join(root, target)))
            if (!entry.endsWith(".test.ts"))
              found.add(posix.join(target, entry));
      }
  }
  return found;
}

export function packedScope(paths: readonly string[] | null): boolean {
  if (paths === null) return true;
  return paths.some(
    (path) =>
      packedTest.test(path) ||
      (publishedInput.test(path) && !neverPublished.test(path)) ||
      packagingInput.test(path) ||
      jobInput.test(path) ||
      (references ??= referencedFiles()).has(path),
  );
}
