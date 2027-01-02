import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { writeGenerated } from "./gen/write.ts";

export async function bundleModuleCode(path: string): Promise<string> {
  const result = await Bun.build({
    entrypoints: [path],
    target: "node",
    format: "cjs",
  });
  if (!result.success || result.outputs.length !== 1)
    throw new AggregateError(result.logs, `Could not bundle ${path}`);
  const code = await result.outputs[0]!.text();
  if (new Bun.Transpiler({ loader: "js" }).scan(code).imports.length !== 0)
    throw new Error(`${path} must be self-contained`);
  return `(() => { const module = { exports: {} }; const exports = module.exports;\n${code}\nreturn module.exports; })()`;
}

async function inlineModule(
  entry: string,
  path: string,
  marker: string,
): Promise<string> {
  if (entry.split(marker).length !== 2)
    throw new Error(`Expected one import of ${path}`);
  const bundled = await bundleModuleCode(path);
  return entry.replace(marker, () => bundled);
}

export async function inlineWorkPrimitives(
  entry: string,
  path: string,
): Promise<string> {
  const recordRequire = 'require("./record-primitives.ts")';
  const withRecords = await inlineModule(entry, path, recordRequire);
  const files = join(dirname(path), "file-declarations.ts");
  const withFiles = await inlineModule(
    withRecords,
    files,
    'require("./file-declarations.ts")',
  );
  const withLaneModules = await inlineModule(
    withFiles,
    join(dirname(path), "lane-modules.ts"),
    'require("./lane-modules.ts")',
  );
  return inlineGithubEnv(withLaneModules, dirname(path));
}

export function inlineGithubEnv(entry: string, block: string): Promise<string> {
  return inlineModule(
    entry,
    join(block, "../../contract/github-env.ts"),
    'require("../../contract/github-env.ts")',
  );
}

export function bundleJobs(root: string) {
  const blocks = join(root, "src/blocks");
  const present = new Set(readdirSync(blocks));
  return [
    {
      block: "capture",
      entry: "entry.cjs",
      module: "blocks/capture/extract.ts",
      specifier: "./extract",
    },
    {
      block: "work",
      entry: "entry.cjs",
      module: "blocks/work/record-primitives.ts",
      specifier: "./record-primitives",
    },
    {
      block: "work",
      entry: "entry.cjs",
      module: "blocks/work/file-declarations.ts",
      specifier: "./file-declarations",
    },
    {
      block: "work",
      entry: "entry.cjs",
      module: "blocks/work/lane-modules.ts",
      specifier: "./lane-modules",
    },
    {
      block: "memory",
      entry: "index.cjs",
      module: "blocks/memory/pr-evidence.ts",
      specifier: "./pr-evidence",
    },
    {
      block: "memory",
      entry: "index.cjs",
      module: "contract/snapshot-rev.ts",
      specifier: "../../contract/snapshot-rev",
    },
    {
      block: "memory",
      entry: "index.cjs",
      module: "blocks/memory/history.ts",
      specifier: "./history",
    },
    {
      block: "memory",
      entry: "index.cjs",
      module: "blocks/memory/validity.ts",
      specifier: "./validity",
    },
    {
      block: "memory",
      entry: "index.cjs",
      module: "contract/note-match.ts",
      specifier: "../../contract/note-match",
    },
    {
      block: "report",
      entry: "entry.cjs",
      module: "blocks/report/store.ts",
      specifier: "./store",
    },
    {
      block: "agent",
      entry: "entry.cjs",
      module: "contract/rooted-paths.ts",
      specifier: "../../contract/rooted-paths",
    },
    {
      block: "agent",
      entry: "entry.cjs",
      module: "contract/env-value.ts",
      specifier: "../../contract/env-value",
    },
    {
      block: "accounts",
      entry: "entry.cjs",
      module: "contract/display-text.ts",
      specifier: "../../contract/display-text",
    },
    {
      block: "work",
      entry: "entry.cjs",
      module: "contract/github-env.ts",
      specifier: "../../contract/github-env",
    },
    {
      block: "check",
      entry: "entry.cjs",
      module: "contract/github-env.ts",
      specifier: "../../contract/github-env",
    },
  ].filter(({ block, entry }) => {
    if (!present.has(block)) return false;
    const manifest = JSON.parse(
      readFileSync(join(blocks, block, "forge.block.json"), "utf8"),
    ) as { entry?: unknown };
    if (manifest.entry !== entry)
      throw new Error(`Expected ${block}/${entry} in forge.block.json`);
    return true;
  });
}

export async function bundleBlocks(root: string): Promise<void> {
  const jobs = bundleJobs(root);
  for (const { block, entry, module, specifier } of jobs) {
    const entryPath = join(root, "dist/src/blocks", block, entry);
    const marker = `require("${specifier}.ts")`;
    writeGenerated(
      entryPath,
      await inlineModule(
        readFileSync(entryPath, "utf8").replaceAll(
          `require("${specifier}.js")`,
          marker,
        ),
        join(root, "src", module),
        marker,
      ),
    );
  }
  if (!jobs.some((job) => job.block === "agent")) return;
  const agent = readFileSync(
    join(root, "dist/src/blocks/agent/entry.cjs"),
    "utf8",
  );
  if (/\brequire\s*\(/.test(agent))
    throw new Error("Bundled agent entry must be self-contained");
}

if (import.meta.main) await bundleBlocks(resolve(import.meta.dirname, ".."));
