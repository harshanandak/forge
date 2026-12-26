import { builtinModules } from "node:module";
import { resolve } from "node:path";
import * as ts from "typescript/unstable/ast";
import { API } from "typescript/unstable/async";
import { createVirtualFileSystem } from "typescript/unstable/fs";
import type { SourceFile, Violation } from "./repo.ts";
import { CODE_FILE, isTestFile } from "./repo.ts";

/** Code that must stay pure: it reaches the OS only through a port, never by importing a platform module. */
export const PURE_PREFIXES: readonly string[] = [
  "src/core/",
  "src/contract/",
  "src/ports/",
];

export function isPureFile(path: string): boolean {
  return (
    CODE_FILE.test(path) &&
    !isTestFile(path) &&
    PURE_PREFIXES.some((prefix) => path.startsWith(prefix))
  );
}

interface ModuleRule {
  readonly allowed: boolean;
  readonly reason: string;
}

const deny = (reason: string): ModuleRule => ({ allowed: false, reason });
const allow = (reason: string): ModuleRule => ({ allowed: true, reason });

/**
 * The one table. Key is the module with `node:` and any subpath removed (`node:fs/promises` is `fs`).
 * A Node built-in missing from the table is denied: add it here, with a reason, once it is known pure.
 */
export const NODE_MODULES: ReadonlyMap<string, ModuleRule> = new Map([
  ["fs", deny("file access goes through a port")],
  [
    "path",
    deny("path.resolve reads the working directory; take paths as data"),
  ],
  ["os", deny("host facts (home, tmp, platform) come from a port")],
  ["child_process", deny("spawning is the process port")],
  ["worker_threads", deny("threads are an adapter concern")],
  ["net", deny("network access goes through a port")],
  ["http", deny("network access goes through a port")],
  ["https", deny("network access goes through a port")],
  ["http2", deny("network access goes through a port")],
  ["tls", deny("network access goes through a port")],
  ["dgram", deny("network access goes through a port")],
  ["dns", deny("network access goes through a port")],
  ["cluster", deny("process management is an adapter concern")],
  ["process", deny("ambient process state is an explicit argument or a port")],
  [
    "url",
    deny(
      "fileURLToPath and pathToFileURL are file helpers; use the global URL",
    ),
  ],
  ["module", deny("createRequire loads code from disk")],
  ["readline", deny("terminal input is a surface concern")],
  ["tty", deny("terminal state is a surface concern")],
  ["v8", deny("runtime internals")],
  ["vm", deny("runtime internals")],
  ["inspector", deny("runtime internals")],
  ["perf_hooks", deny("time comes from the clock port")],
  ["sqlite", deny("storage is the store port")],
  ["assert", deny("tests only; core fails with a typed failure")],
  ["crypto", allow("hashing and digests are pure computation")],
  ["util", allow("types and formatting only")],
  ["events", allow("in-memory emitter")],
  ["buffer", allow("in-memory bytes")],
  ["string_decoder", allow("in-memory text decoding")],
  ["async_hooks", allow("in-memory context propagation")],
]);

const BUILTINS = new Set(
  builtinModules.map((m) => m.replace(/^node:/, "").split("/")[0]),
);

/** `process.<member>` reads that make a result depend on the host; broader than this hits a port parameter named `process`. */
export const PROCESS_MEMBERS: readonly string[] = [
  "cwd",
  "env",
  "argv",
  "platform",
  "exit",
  "stdin",
  "stdout",
  "stderr",
  "hrtime",
  "pid",
];

/** Blank out comments (and, when asked, string contents) so patterns match code only; positions and newlines are kept. */
export function maskSource(text: string, maskStrings: boolean): string {
  const out: string[] = [];
  const blank = (ch: string): string => (ch === "\n" || ch === "\r" ? ch : " ");
  const literal = (chars: string): string =>
    maskStrings ? [...chars].map(blank).join("") : chars;
  // Brace depth at each open `${`, so the template resumes at the matching `}`.
  const resume: number[] = [];
  let depth = 0;
  let inTemplate = false;
  let i = 0;
  const n = text.length;

  while (i < n) {
    const ch = text[i] ?? "";
    const next = text[i + 1] ?? "";
    if (inTemplate) {
      if (ch === "\\") {
        out.push(literal(ch + next));
        i += 2;
      } else if (ch === "`") {
        out.push(ch);
        inTemplate = false;
        i += 1;
      } else if (ch === "$" && next === "{") {
        out.push("${");
        resume.push(depth);
        depth += 1;
        inTemplate = false;
        i += 2;
      } else {
        out.push(literal(ch));
        i += 1;
      }
    } else if (ch === "/" && next === "/") {
      while (i < n && text[i] !== "\n") {
        out.push(" ");
        i += 1;
      }
    } else if (ch === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end === -1 ? n : end + 2;
      out.push([...text.slice(i, stop)].map(blank).join(""));
      i = stop;
    } else if (ch === "'" || ch === '"') {
      out.push(ch);
      i += 1;
      while (i < n && text[i] !== ch && text[i] !== "\n") {
        const escaped = text[i] === "\\" && i + 1 < n;
        out.push(
          literal(
            escaped ? (text[i] ?? "") + (text[i + 1] ?? "") : (text[i] ?? ""),
          ),
        );
        i += escaped ? 2 : 1;
      }
      if (text[i] === ch) {
        out.push(ch);
        i += 1;
      }
    } else if (ch === "`") {
      out.push(ch);
      inTemplate = true;
      i += 1;
    } else {
      if (ch === "{") depth += 1;
      if (ch === "}") {
        depth -= 1;
        if (resume[resume.length - 1] === depth) {
          resume.pop();
          inTemplate = true;
        }
      }
      out.push(ch);
      i += 1;
    }
  }
  return out.join("");
}

function judge(specifier: string): string | undefined {
  if (specifier.startsWith(".") || specifier.startsWith("#")) return undefined;
  if (specifier === "bun" || specifier.startsWith("bun:")) {
    return "Bun APIs belong in an adapter; core runs on any runtime";
  }
  const bare = specifier.replace(/^node:/, "");
  const root = bare.split("/")[0] ?? bare;
  const rule = NODE_MODULES.get(root);
  if (rule !== undefined) return rule.allowed ? undefined : rule.reason;
  if (BUILTINS.has(root)) {
    return `"${root}" is not on the pure-module list in test/structure/lib/platform.ts; add it there with a reason if it is pure`;
  }
  return undefined;
}

const cryptoNames = new Set([
  "createHash",
  "timingSafeEqual",
  "createPublicKey",
  "verify",
  "sign",
]);

function pureCrypto(node: ts.Node): boolean {
  const clause = ts.isImportDeclaration(node) ? node.importClause : undefined;
  if (clause?.name) return false;
  const bindings = ts.isExportDeclaration(node)
    ? node.exportClause
    : clause?.namedBindings;
  if (
    !bindings ||
    !(ts.isNamedImports(bindings) || ts.isNamedExports(bindings))
  )
    return false;
  const types = ts.isExportDeclaration(node)
    ? node.isTypeOnly
    : clause?.phaseModifier === ts.SyntaxKind.TypeKeyword;
  return (
    bindings.elements.length > 0 &&
    bindings.elements.every((item) => {
      const name = (item.propertyName ?? item.name).text;
      return (
        cryptoNames.has(name) ||
        (name === "KeyObject" && (types || item.isTypeOnly))
      );
    })
  );
}

function member(node: ts.Node): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (
    ts.isElementAccessExpression(node) &&
    ts.isStringLiteralLikeNode(node.argumentExpression)
  )
    return node.argumentExpression.text;
  return undefined;
}

function moduleReference(node: ts.Node): ts.Node | undefined {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
    return node.moduleSpecifier;
  if (ts.isExternalModuleReference(node)) return node.expression;
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
    return node.argument.literal;
  if (ts.isCallExpression(node)) {
    const fn = node.expression;
    if (
      fn.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(fn) && fn.text === "require") ||
      member(fn) === "require"
    )
      return node.arguments?.[0] ?? node;
  }
  return undefined;
}

export async function findPlatformViolations(
  files: readonly SourceFile[],
): Promise<Violation[]> {
  const violations: Violation[] = [];
  const pure = files.filter((f) => isPureFile(f.path));
  if (!pure.length) return [];
  const mount = resolve("/.platform-boundary").replaceAll("\\", "/");
  const config = mount + "/tsconfig.json";
  const inputs = pure.map((file, i) => ({
    file,
    path: mount + "/" + i + "-" + file.path.split("/").at(-1),
  }));
  const virtual = Object.fromEntries(
    inputs.map(({ file, path }) => [path, file.text]),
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
    if (!project) throw new Error("Missing platform guard parser project");
    for (const { file, path } of inputs) {
      const source = await project.program.getSourceFile(path);
      if (!source) throw new Error("Missing parser input: " + file.path);
      const report = (node: ts.Node, message: string): void => {
        violations.push({
          rule: "platform-boundary",
          file: file.path,
          line:
            source.getLineAndCharacterOfPosition(node.getStart(source)).line +
            1,
          message,
        });
      };
      const references: ts.Identifier[] = [];
      function visit(node: ts.Node): void {
        const ref = moduleReference(node);
        if (ref) {
          if (!ts.isStringLiteralLikeNode(ref))
            report(
              node,
              "dynamic import or require with a computed specifier cannot be checked; name the module literally",
            );
          else {
            const why =
              /^(?:node:)?crypto(?:\/|$)/.test(ref.text) && !pureCrypto(node)
                ? "only named pure crypto operations are allowed"
                : judge(ref.text);
            if (why)
              report(
                node,
                `"${ref.text}": ${why}; reach the OS through a port in src/ports implemented under src/adapters`,
              );
          }
        }
        if (ts.isIdentifier(node)) {
          const name = node.text;
          const parent = node.parent;
          const property =
            ts.isPropertyAccessExpression(parent) && parent.name === node;
          const key = member(property ? parent.parent : parent);
          if (name === "getBuiltinModule" || name === "createRequire")
            report(
              node,
              `"${name}" loads platform modules past the import check`,
            );
          if (
            name === "globalThis" &&
            key &&
            ["process", "Bun", "crypto"].includes(key)
          )
            report(node, `reads globalThis.${key}; use a port`);
          if (
            name === "globalThis" &&
            ts.isVariableDeclaration(parent) &&
            ts.isObjectBindingPattern(parent.name)
          ) {
            for (const item of parent.name.elements) {
              const binding = item.propertyName ?? item.name;
              if (!binding) continue;
              if (
                (ts.isIdentifier(binding) || ts.isStringLiteral(binding)) &&
                ["process", "Bun", "crypto"].includes(binding.text)
              )
                report(item, `reads globalThis.${binding.text}; use a port`);
            }
          }
          if (name === "process" || name === "Bun") {
            if (key && (name === "Bun" || PROCESS_MEMBERS.includes(key)))
              report(node, `reads ${name}.${key}; use a port`);
            else if (!property) references.push(node);
          }
        }
        node.forEachChild(visit);
      }
      visit(source);
      if (references.length) {
        const symbols = await project.checker.getSymbolAtLocation(references);
        references.forEach((ref, index) => {
          if (!symbols[index])
            report(ref, `reads ambient ${ref.text}; use a port`);
        });
      }
    }
  } finally {
    await api.close();
  }
  return violations;
}
