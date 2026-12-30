import { resolve } from "node:path";
import * as ts from "typescript/unstable/ast";
import { API } from "typescript/unstable/async";
import { createVirtualFileSystem } from "typescript/unstable/fs";
import { createHash } from "node:crypto";

export const registrationPath = "src/registration.ts";

const reviewedLoaderSha256 = [
  "e2647e4a7b2101402c5dbca92abb3d56f6cac68c1cb549eb1eda2ee164fb7d79",
  "8b813d9e86235ecfb99e20857e2cf5abaa0311982c52e9d65bfe34d7217129e3",
];

export function reviewedRegistration(tree: ts.SourceFile) {
  const source = tree.text;
  const loader = /^const load = [\s\S]*?^}\r?\n/m.exec(source);
  if (
    !loader ||
    !reviewedLoaderSha256.includes(
      createHash("sha256")
        .update(loader[0].replaceAll("\r\n", "\n"))
        .digest("hex"),
    )
  )
    return undefined;
  const imports = source.slice(0, loader.index).replaceAll("\r\n", "\n");
  const required =
    'import { createRequire } from "node:module";\nimport { fileURLToPath } from "node:url";\nimport { ForgeFailure } from "./contract/failure.ts";\n';
  if (!imports.startsWith(required)) return undefined;
  const types = imports.slice(required.length);
  if (
    types
      .replace(
        /^import type \* as \w+ from "\.\/blocks\/[\w-]+\/[\w-]+\.ts";$/gm,
        "",
      )
      .trim()
  )
    return undefined;
  const start = loader.index;
  const end = start + loader[0].length;
  const entries = collectEntries();
  return entries ? { entries, start, end } : undefined;

  function collectEntries() {
    const urls = new Set<ts.Node>();
    const entries: string[] = [];
    function invalid(node: ts.Node): boolean {
      if (urls.has(node)) return false;
      if (
        ts.isImportDeclaration(node) &&
        node.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword
      )
        return true;
      if (
        ts.isStringLiteralLikeNode(node) &&
        ["require", "createRequire"].includes(node.text)
      )
        return true;
      if (
        ts.isMetaProperty(node) ||
        ts.isExportDeclaration(node) ||
        ts.isImportEqualsDeclaration(node) ||
        node.kind === ts.SyntaxKind.ImportKeyword
      )
        return true;
      if (ts.isIdentifier(node)) {
        if (["load", "createRequire", "require"].includes(node.text))
          return true;
        if (node.text === "eval" || node.text === "getBuiltinModule")
          return true;
        if (node.text === "URL" && ts.isDeclarationName(node)) return true;
        if (node.text === "registration") {
          const call = node.parent;
          if (
            !ts.isCallExpression(call) ||
            call.expression !== node ||
            call.questionDotToken
          )
            return true;
          const args = call.arguments.map((arg) => arg.getText(tree)).join(",");
          const match =
            /^"forge\/[\w-]+",new URL\("(\.\/blocks\/[\w-]+\/[\w-]+\.ts)", import\.meta\.url\)$/.exec(
              args,
            );
          if (!match) return true;
          urls.add(call.arguments[1]!);
          entries.push(match[1]!);
        }
      }
      return node.forEachChild((child) => invalid(child) || undefined) ?? false;
    }
    for (const statement of tree.statements.slice(3)) {
      if (statement.getStart(tree) >= start && statement.end <= end) continue;
      if (invalid(statement)) return undefined;
    }
    return entries.length ? entries : undefined;
  }
}

export async function registrationEntries(text: string) {
  const config = resolve("/guard/tsconfig.json").replaceAll("\\", "/");
  const file = config.replace("tsconfig.json", "registration.ts");
  const fs = createVirtualFileSystem({
    [config]:
      '{"files":["registration.ts"],"compilerOptions":{"noLib":true,"types":[]}}',
    [file]: text,
  });
  const api = new API({ fs });
  try {
    const snapshot = await api.updateSnapshot({ openProjects: [config] });
    const program = snapshot.getProject(config)?.program;
    if (!program || (await program.getSyntacticDiagnostics(file)).length)
      return undefined;
    const tree = await program.getSourceFile(file);
    return tree && reviewedRegistration(tree)?.entries;
  } finally {
    await api.close();
  }
}
