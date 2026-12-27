import { resolve } from "node:path";
import * as ts from "typescript/unstable/ast";
import { API, type Project } from "typescript/unstable/async";
import { createVirtualFileSystem } from "typescript/unstable/fs";
import type { SourceFile } from "./repo.ts";

export function member(node: ts.Node): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (
    ts.isElementAccessExpression(node) &&
    ts.isStringLiteralLikeNode(node.argumentExpression)
  )
    return node.argumentExpression.text;
  return undefined;
}

export async function parseFiles(
  files: readonly SourceFile[],
  visit: (
    file: SourceFile,
    source: ts.SourceFile,
    project: Project,
  ) => void | Promise<void>,
): Promise<void> {
  if (!files.length) return;
  const mount = resolve("/.structure-guard").replaceAll("\\", "/");
  const config = mount + "/tsconfig.json";
  const inputs = files.map((file, i) => ({
    file,
    path: mount + "/" + i + "-" + file.path.split("/").at(-1),
  }));
  // The native parser strips a BOM before computing offsets into the virtual text.
  const virtual = Object.fromEntries(
    inputs.map(({ file, path }) => [path, file.text.replace(/^\uFEFF/, "")]),
  );
  virtual[config] = JSON.stringify({
    compilerOptions: {
      allowJs: true,
      noLib: true,
      noResolve: true,
      types: [],
      moduleDetection: "force",
    },
    files: inputs.map((input) => input.path),
  });
  const api = new API({ fs: createVirtualFileSystem(virtual) });
  try {
    const snapshot = await api.updateSnapshot({ openProjects: [config] });
    const project = snapshot.getProject(config);
    if (!project) throw new Error("Missing structure guard parser project");
    await Promise.all(
      inputs.map(async ({ file, path }) => {
        const source = await project.program.getSourceFile(path);
        if (!source) throw new Error("Missing parser input: " + file.path);
        await visit(file, source, project);
      }),
    );
  } finally {
    await api.close();
  }
}
