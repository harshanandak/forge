import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { writeGenerated } from "./gen/write.ts";

async function inlineModule(
  entry: string,
  path: string,
  marker: string,
): Promise<string> {
  if (entry.split(marker).length !== 2)
    throw new Error(`Expected one import of ${path}`);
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
  return entry.replace(
    marker,
    () =>
      `(() => { const module = { exports: {} }; const exports = module.exports;\n${code}\nreturn module.exports; })()`,
  );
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
  return inlineGithubEnv(withFiles, dirname(path));
}

export function inlineGithubEnv(entry: string, block: string): Promise<string> {
  return inlineModule(
    entry,
    join(block, "../../contract/github-env.ts"),
    'require("../../contract/github-env.ts")',
  );
}

if (import.meta.main) {
  const root = resolve(import.meta.dirname, "..");
  for (const { block, module, specifier } of [
    {
      block: "work",
      module: "blocks/work/record-primitives.ts",
      specifier: "./record-primitives",
    },
    {
      block: "work",
      module: "blocks/work/file-declarations.ts",
      specifier: "./file-declarations",
    },
    {
      block: "report",
      module: "blocks/report/store.ts",
      specifier: "./store",
    },
    {
      block: "agent",
      module: "contract/rooted-paths.ts",
      specifier: "../../contract/rooted-paths",
    },
    {
      block: "agent",
      module: "contract/env-value.ts",
      specifier: "../../contract/env-value",
    },
    {
      block: "accounts",
      module: "contract/display-text.ts",
      specifier: "../../contract/display-text",
    },
    {
      block: "work",
      module: "contract/github-env.ts",
      specifier: "../../contract/github-env",
    },
    {
      block: "check",
      module: "contract/github-env.ts",
      specifier: "../../contract/github-env",
    },
  ]) {
    const entry = join(root, "dist/src/blocks", block, "entry.cjs");
    const marker = `require("${specifier}.ts")`;
    writeGenerated(
      entry,
      await inlineModule(
        readFileSync(entry, "utf8").replaceAll(
          `require("${specifier}.js")`,
          marker,
        ),
        join(root, "src", module),
        marker,
      ),
    );
  }
  const agent = readFileSync(
    join(root, "dist/src/blocks/agent/entry.cjs"),
    "utf8",
  );
  if (/\brequire\s*\(/.test(agent))
    throw new Error("Bundled agent entry must be self-contained");
}
