import { isBuiltin } from "node:module";

const FREE_REQUIRE = "__forge_free_require__";
const IMPORT_TEXT = "__forge_import_text__";
const IMPORT_CALL = "__forge_import_call__";
const entryScanner = new Bun.Transpiler({
  loader: "js",
  deadCodeElimination: false,
  define: { require: FREE_REQUIRE, [IMPORT_TEXT]: IMPORT_CALL },
});

export function importProblems(
  entry: string,
  source: string,
  ownProcess: boolean,
): string[] {
  const marked = entryScanner
    .transformSync(source)
    .replace(/(?<![\w$.])import\b(?=\s*\()/g, IMPORT_TEXT);
  const code = entryScanner.transformSync(marked);
  const named = entryScanner.scan(source).imports.map(({ path }) => path);
  const loaded = [
    ...code.matchAll(
      new RegExp(
        `(?:${FREE_REQUIRE}|${IMPORT_CALL})\\s*(?:\\(\\s*["'\`]([^"'\`]*))?`,
        "g",
      ),
    ),
  ].map(([, path]) => path ?? "a computed name");
  return [...new Set([...named, ...loaded])]
    .filter((path) => !(ownProcess && isBuiltin(path)))
    .map(
      (path) =>
        `${entry} imports ${path}; an installed block runs as one file, so bundle it into ${entry}`,
    );
}
