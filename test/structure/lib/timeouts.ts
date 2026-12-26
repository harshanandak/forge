import * as ts from "typescript/unstable/ast";
import { member, parseFiles } from "./syntax.ts";
import type { SourceFile, Violation } from "./repo.ts";
import { TEST_FILE } from "./repo.ts";

// Other structure guards still use maskLiterals. Timeout checks use syntax only.
const LINE_END = /[\n\r\u2028\u2029]/;
const REGEX_PREFIX =
  /(?<=[([{:;,=!&|?}*/%<>^~]|(?<!\+)\+|(?<!-)-|(?<![\w$.])(?:return|throw|case|yield|await|typeof|void|delete|in|instanceof))/y;

function blank(text: string, from: number, to: number): string {
  return text.slice(from, to).replace(/[^\n]/g, " ");
}

/** Index just past the template literal whose opening backtick is at `start`. */
function templateEnd(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length && text[i] !== "`") {
    if (text[i] === "\\") {
      i += 2;
    } else if (text[i] === "$" && text[i + 1] === "{") {
      let depth = 0;
      for (; i < text.length; i += 1) {
        if (text[i] === "{") depth += 1;
        if (text[i] === "}" && --depth === 0) break;
      }
      i += 1;
    } else {
      i += 1;
    }
  }
  return i + 1;
}

function regexEnd(text: string, start: number): number {
  let inClass = false;
  let end = start + 1;
  for (; end < text.length; end += 1) {
    const ch = text.charAt(end);
    if (LINE_END.test(ch)) break;
    if (ch === "\\" && !LINE_END.test(text.charAt(end + 1))) end += 1;
    else if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      do end += 1;
      while (/[a-z]/i.test(text.charAt(end)));
      return end;
    }
  }
  return -end;
}

/** Same text with comment and string contents blanked, so scanning sees only code. */
export function maskLiterals(text: string): string {
  let out = "";
  let i = 0;
  let canStartRegex = true;
  let failedRegexUntil = 0;
  while (i < text.length) {
    const ch = text.charAt(i);
    const next = text[i + 1];
    let end = i;
    if (ch === "/" && next === "/") {
      end = text.indexOf("\n", i);
      if (end === -1) end = text.length;
    } else if (ch === "/" && next === "*") {
      const close = text.indexOf("*/", i + 2);
      end = close === -1 ? text.length : close + 2;
    } else if (ch === "/" && canStartRegex && i >= failedRegexUntil) {
      end = regexEnd(text, i);
      if (end < 0) failedRegexUntil = -end;
    } else if (ch === '"' || ch === "'") {
      end = i + 1;
      while (end < text.length && text[end] !== ch && text[end] !== "\n") {
        end += text[end] === "\\" ? 2 : 1;
      }
      end += 1;
    } else if (ch === "`") {
      end = templateEnd(text, i);
    }
    if (end > i) {
      out += blank(text, i, Math.min(end, text.length));
      if (ch !== "/" || (next !== "/" && next !== "*")) canStartRegex = false;
      i = end;
    } else {
      out += ch;
      if (!/\s/.test(ch)) {
        REGEX_PREFIX.lastIndex = i + 1;
        canStartRegex = REGEX_PREFIX.test(text);
      }
      i += 1;
    }
  }
  return out;
}

const curried = new Set(["each", "skipIf", "if", "todoIf"]);

function registration(node: ts.CallExpression, names: Set<string>): boolean {
  let fn = node.expression;
  let applied = false;
  if (ts.isCallExpression(fn)) {
    applied = true;
    fn = fn.expression;
  }
  let factory = false;
  while (
    ts.isPropertyAccessExpression(fn) ||
    ts.isElementAccessExpression(fn)
  ) {
    const key = member(fn);
    if (key === "skip" || key === "todo") return false;
    if (key && curried.has(key)) factory = true;
    fn = fn.expression;
  }
  return applied === factory && ts.isIdentifier(fn) && names.has(fn.text);
}

export async function findMissingTimeouts(
  files: readonly SourceFile[],
): Promise<Violation[]> {
  const violations: Violation[] = [];
  await parseFiles(
    files.filter((f) => TEST_FILE.test(f.path)),
    (file, source) => {
      const names = new Set(["test", "it"]);
      for (const stmt of source.statements) {
        if (
          !ts.isImportDeclaration(stmt) ||
          !ts.isStringLiteral(stmt.moduleSpecifier) ||
          stmt.moduleSpecifier.text !== "bun:test"
        )
          continue;
        const bindings = stmt.importClause?.namedBindings;
        if (bindings && ts.isNamedImports(bindings)) {
          for (const item of bindings.elements) {
            if (
              item.propertyName?.text === "test" ||
              item.propertyName?.text === "it"
            )
              names.add(item.name.text);
          }
        }
      }
      function visit(node: ts.Node): void {
        if (ts.isCallExpression(node) && registration(node, names)) {
          const timeout = node.arguments?.[2];
          if (
            !timeout ||
            ts.isStringLiteralLikeNode(timeout) ||
            ts.isTemplateExpression(timeout) ||
            ts.isRegularExpressionLiteral(timeout)
          ) {
            violations.push({
              rule: "test-timeouts",
              file: file.path,
              line:
                source.getLineAndCharacterOfPosition(node.getStart(source))
                  .line + 1,
              message:
                "test declares no explicit timeout; pass one as the third argument or call setDefaultTimeout(<ms>) at the top of the file",
            });
          }
        }
        node.forEachChild(visit);
      }
      for (const stmt of source.statements) {
        if (
          ts.isExpressionStatement(stmt) &&
          ts.isCallExpression(stmt.expression)
        ) {
          const call = stmt.expression;
          if (
            ts.isIdentifier(call.expression) &&
            call.expression.text === "setDefaultTimeout" &&
            call.arguments?.length === 1 &&
            call.arguments[0] &&
            ts.isNumericLiteral(call.arguments[0]) &&
            /^\d[\d_]*$/.test(call.arguments[0].getText(source))
          )
            break;
        }
        visit(stmt);
      }
    },
  );
  return violations;
}
