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

function controllerNameOf(signal: string): string | undefined {
  return /^([A-Za-z_$][\w$]*)\.signal$/.exec(signal)?.[1];
}

function isLoop(node: ts.Node): boolean {
  return (
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node)
  );
}

function isAbortCallOn(
  node: ts.Node,
  name: string,
  source: ts.SourceFile,
): boolean {
  if (!ts.isCallExpression(node)) return false;
  if (member(node.expression) !== "abort") return false;
  const target = node.expression;
  if (
    !ts.isPropertyAccessExpression(target) &&
    !ts.isElementAccessExpression(target)
  )
    return false;
  return normalizeSignal(target.expression.getText(source)) === name;
}

function isFreshControllerDeclaration(node: ts.Node, name: string): boolean {
  if (!ts.isVariableDeclaration(node)) return false;
  if (!ts.isIdentifier(node.name) || node.name.text !== name) return false;
  const list = node.parent;
  if (!list || !ts.isVariableDeclarationList(list)) return false;
  if ((list.flags & ts.NodeFlags.Const) === 0) return false;
  if (!list.parent || !ts.isVariableStatement(list.parent)) return false;
  const init = node.initializer;
  if (!init || !ts.isNewExpression(init)) return false;
  if (
    !ts.isIdentifier(init.expression) ||
    init.expression.text !== "AbortController"
  )
    return false;
  return !init.arguments || init.arguments.length === 0;
}

function isBindingNamed(node: ts.Node, name: string): boolean {
  if (
    !ts.isVariableDeclaration(node) &&
    !ts.isParameterDeclaration(node) &&
    !ts.isBindingElement(node) &&
    !ts.isFunctionDeclaration(node) &&
    !ts.isClassDeclaration(node)
  )
    return false;
  return Boolean(
    node.name && ts.isIdentifier(node.name) && node.name.text === name,
  );
}

function isFreshLocalController(
  scope: ts.Node,
  listener: ts.Node,
  signal: string,
  source: ts.SourceFile,
): boolean {
  const controllerName = controllerNameOf(signal);
  if (controllerName === undefined) return false;
  const name = controllerName;
  const bindings: ts.Node[] = [];
  function collect(node: ts.Node): void {
    if (node !== scope && isScopeBoundary(node)) return;
    if (isBindingNamed(node, name)) bindings.push(node);
    node.forEachChild(collect);
  }
  collect(scope);
  if (bindings.length !== 1) return false;
  const decl = bindings[0]!;
  if (!isFreshControllerDeclaration(decl, name)) return false;
  const block = decl.parent?.parent?.parent;
  if (!block) return false;
  let current: ts.Node | undefined = listener.parent;
  while (current && current !== block) {
    if (isLoop(current)) return false;
    current = current.parent;
  }
  if (current !== block) return false;
  const declEnd = decl.getEnd();
  const listenerStart = listener.getStart(source);
  if (declEnd > listenerStart) return false;
  let invalidated = false;
  function scan(node: ts.Node): void {
    if (invalidated) return;
    if (node !== scope && isScopeBoundary(node)) return;
    const pos = node.getStart(source);
    if (
      pos >= declEnd &&
      pos < listenerStart &&
      (ts.isAwaitExpression(node) ||
        (ts.isForOfStatement(node) && node.awaitModifier !== undefined) ||
        isAbortCallOn(node, name, source))
    ) {
      invalidated = true;
      return;
    }
    node.forEachChild(scan);
  }
  scan(scope);
  return !invalidated;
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
        if (
          !hasAbortCheck(enclosing, signal, source) &&
          !isFreshLocalController(enclosing, node, signal, source)
        ) {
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
