import { resolve } from "node:path";
import * as ts from "typescript/unstable/ast";
import { API } from "typescript/unstable/sync";
import { createVirtualFileSystem } from "typescript/unstable/fs";
import { createHash } from "node:crypto";

export const registrationPath = "src/registration.ts";

const reviewedLoaderSha256 = [
  "e2647e4a7b2101402c5dbca92abb3d56f6cac68c1cb549eb1eda2ee164fb7d79",
  "8b813d9e86235ecfb99e20857e2cf5abaa0311982c52e9d65bfe34d7217129e3",
];

export function registrationEntries(text: string): string[] | undefined {
  const source = text.replaceAll("\r\n", "\n");
  const loader = /^const load = [\s\S]*?^}\n/m.exec(source);
  if (
    !loader ||
    !reviewedLoaderSha256.includes(
      createHash("sha256").update(loader[0]).digest("hex"),
    )
  )
    return undefined;
  const imports = source.slice(0, loader.index);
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
  const config = resolve("/guard/tsconfig.json").replaceAll("\\", "/");
  const file = config.replace("tsconfig.json", "registration.ts");
  const fs = createVirtualFileSystem({
    [config]:
      '{"files":["registration.ts"],"compilerOptions":{"noLib":true,"types":[]}}',
    [file]: source.slice(loader.index + loader[0].length),
  });
  const api = new API({ fs });
  try {
    const snapshot = api.updateSnapshot({ openProjects: [config] });
    const program = snapshot.getProject(config)?.program;
    const tree = program?.getSourceFile(file);
    if (!tree || program?.getSyntacticDiagnostics(file).length)
      return undefined;
    const entries: string[] = [];
    function invalid(node: ts.Node): boolean {
      if (ts.isImportDeclaration(node))
        return node.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword;
      if (
        ts.isExportDeclaration(node) ||
        ts.isImportEqualsDeclaration(node) ||
        node.kind === ts.SyntaxKind.ImportKeyword
      )
        return true;
      if (ts.isIdentifier(node)) {
        if (["load", "createRequire", "require"].includes(node.text))
          return true;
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
          entries.push(match[1]!);
        }
      }
      return node.forEachChild((child) => invalid(child) || undefined) ?? false;
    }
    return invalid(tree) || !entries.length ? undefined : entries;
  } finally {
    api.close();
  }
}
