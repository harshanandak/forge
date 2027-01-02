import * as ts from "typescript/unstable/ast";
import { member, parseFiles } from "./syntax.ts";
import type { SourceFile, Violation } from "./repo.ts";
import { CODE_FILE, isTestFile } from "./repo.ts";

function abortSignalTarget(
  node: ts.Node,
  source: ts.SourceFile,
): string | undefined {
  if (!ts.isCallExpression(node)) return undefined;
  if (member(node.expression) !== "addEventListener") return undefined;
  const first = node.arguments?.[0];
  if (!first || !ts.isStringLiteralLikeNode(first) || first.text !== "abort")
    return undefined;
  const receiver = node.expression;
  if (
    !ts.isPropertyAccessExpression(receiver) &&
    !ts.isElementAccessExpression(receiver)
  )
    return undefined;
  return normalizeSignal(receiver.expression.getText(source));
}

function normalizeSignal(text: string): string {
  return text.replace(/\s+/g, "").replace(/\?\./g, ".");
}

function isAbortCheckOn(
  node: ts.Node,
  signal: string,
  source: ts.SourceFile,
): boolean {
  const key = member(node);
  if (key !== "aborted" && key !== "throwIfAborted") return false;
  if (
    !ts.isPropertyAccessExpression(node) &&
    !ts.isElementAccessExpression(node)
  )
    return false;
  return normalizeSignal(node.expression.getText(source)) === signal;
}

function isScopeBoundary(node: ts.Node): boolean {
  if (
    !ts.isFunctionDeclaration(node) &&
    !ts.isFunctionExpression(node) &&
    !ts.isArrowFunction(node) &&
    !ts.isMethodDeclaration(node)
  )
    return false;
  const parent = node.parent;
  if (
    (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
    parent &&
    ts.isNewExpression(parent) &&
    ts.isIdentifier(parent.expression) &&
    parent.expression.text === "Promise"
  )
    return false;
  return true;
}

function hasAbortCheck(
  scope: ts.Node,
  signal: string,
  source: ts.SourceFile,
): boolean {
  let found = false;
  function walk(node: ts.Node): void {
    if (found) return;
    if (isAbortCheckOn(node, signal, source)) {
      found = true;
      return;
    }
    node.forEachChild(walk);
  }
  walk(scope);
  return found;
}

export async function findUncheckedAbortListeners(
  files: readonly SourceFile[],
): Promise<Violation[]> {
  const violations: Violation[] = [];
  const targets = files.filter(
    (file) => CODE_FILE.test(file.path) && !isTestFile(file.path),
  );
  await parseFiles(targets, (file, source) => {
    const scopes: ts.Node[] = [source];
    function visit(node: ts.Node): void {
      const enterScope = isScopeBoundary(node);
      if (enterScope) scopes.push(node);
      const signal = abortSignalTarget(node, source);
      if (signal !== undefined) {
        const enclosing = scopes.at(-1) ?? source;
        if (!hasAbortCheck(enclosing, signal, source)) {
          violations.push({
            rule: "abort-listener",
            file: file.path,
            line:
              source.getLineAndCharacterOfPosition(node.getStart(source)).line +
              1,
            message: `${signal}.addEventListener("abort", ...) has no ${signal}.aborted or ${signal}.throwIfAborted() check in the same function`,
          });
        }
      }
      node.forEachChild(visit);
      if (enterScope) scopes.pop();
    }
    visit(source);
  });
  return violations;
}
