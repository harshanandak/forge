import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const packedTest = /^test\/.*packed\.integration\.test\.ts$/;

const publishedInput =
  /^(?:bin|blocks|schemas|templates|examples\/(?:external-hello|hello-block))\/|^(?:docs\/writing-a-block\.md|LICENSE|CREDITS|README\.md)$/;
const loginCloudAndStart =
  /^src\/(?:adapters\/(?:http|mcp-transport)|blocks\/cloud|surface)\/|^src\/assembly\/(?:(?:cloud|daemon|login|mcp|remote)(?:-[\w-]+)?|command|early-exit|index|(?:async-)?state-client)\.ts$|^src\/(?:version|contract\/failure|ports\/identity-mint)\.ts$/;
const neverPublished = /^(?:bin|src)\/.*\.(?:test\.ts|md)$/;
const packagingInput =
  /^(?:package\.json|bun\.lock|bunfig\.toml|tsconfig(?:\.build|\.serve-bridge)?\.json)$|^tools\/(?:gen|pack-smoke)\//;
const jobInput =
  /^\.github\/(?:workflows\/ci\.yml$|actions\/(?:bun-cache|journey-setup)\/)|^tools\/ci\/(?:change-scope|packed-scope|ci-record)\.ts$/;
const referenceRoots = [
  "tools/build-assets.ts",
  "tools/bundle-cli.ts",
  "tools/bundle-work-primitives.ts",
  "tools/bundle-yaml.ts",
  "tools/check-shipped-blocks.ts",
  "tools/release/packed-manifest.ts",
];
const followed = /^(?:test|tools|field-reports|cloud)\//;
const relativeFile = /["'`](\.{1,2}\/[^"'`\s]+\.\w+)["'`]/g;
const quotedPath = /["'`]([^"'`\s$]{1,200}?)(\/\$\{[^`\n]*)?["'`]/g;

const tracked = (pattern: string) =>
  [...new Bun.Glob(pattern).scanSync(root)].map((path) =>
    path.replaceAll("\\", "/"),
  );

function isDirectory(path: string): boolean {
  return (
    statSync(join(root, path), { throwIfNoEntry: false })?.isDirectory() ===
    true
  );
}

let shipped: ReadonlySet<string> | undefined;
let references: ReadonlySet<string> | undefined;

function shippedOutsideSource(): ReadonlySet<string> {
  const found = new Set(["bin/no-comments.ts", "cloud/src/serve-bridge.ts"]);
  for (const file of found) {
    const path = join(root, file);
    if (!/\.[cm]?ts$/.test(file) || !existsSync(path)) continue;
    for (const [, name = ""] of readFileSync(path, "utf8").matchAll(
      relativeFile,
    ))
      found.add(posix.join(posix.dirname(file), name));
  }
  return new Set([...found].filter((path) => !path.startsWith("src/")));
}

function referencedFiles(): ReadonlySet<string> {
  const found = new Set([
    ...referenceRoots,
    ...tracked("test/**/*packed.integration.test.ts"),
  ]);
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
      ((publishedInput.test(path) || loginCloudAndStart.test(path)) &&
        !neverPublished.test(path)) ||
      packagingInput.test(path) ||
      jobInput.test(path) ||
      (shipped ??= shippedOutsideSource()).has(path) ||
      (references ??= referencedFiles()).has(path),
  );
}
