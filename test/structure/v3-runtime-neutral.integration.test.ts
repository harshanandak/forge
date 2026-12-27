import { builtinModules } from "node:module";
import { posix } from "node:path";
import { expect, test } from "bun:test";
import { importsOf } from "./lib/imports.ts";
import { maskSource } from "./lib/platform.ts";
import {
  CODE_FILE,
  format,
  listRepoFiles,
  readRepoFiles,
  type SourceFile,
  type Violation,
} from "./lib/repo.ts";

const RULE = "v3-runtime-neutral";
const V3_ROOT = /^cloud\/src\/v3(?:-[^/]+\.m?ts|\/.+\.(?:[cm]?[jt]s|[jt]sx))$/;
const EXTENSIONS = [
  ".ts",
  ".mts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
] as const;
const BUILTINS = new Set(
  builtinModules.map((name) => name.replace(/^node:/, "").split("/")[0]),
);
const TOKEN_PATTERN = new RegExp(
  [
    /\b(?:DurableObject\w*|WebSocketPair|acceptWebSocket)\b/,
    /\b(?:ctx|state)\s*\??\.\s*storage\b/,
    /\{[^{}]*\bstorage\b[^{}]*\}\s*=\s*(?:ctx|state)\b/,
    /\bctx\s*\??\.\s*waitUntil\b/,
    /\benv\s*\??\.\s*BUCKET\s*\??\.\s*put\b/,
    /\bcaches\s*\??\.\s*default\b/,
    /\.\s*setAlarm\s*(?:\?\.\s*)?\(/,
  ]
    .map((pattern) => pattern.source)
    .join("|"),
  "g",
);

function runtimeCode(text: string): string {
  const source = maskSource(text, false);
  return maskSource(text, true).replace(
    /(?<=[\w$)\]]\s*(?:\?\.\s*)?)(?<!\b(?:await|case|default|in|of|return|yield)\s*)\[\s*["'`][ \t]*["'`](?:\s*\+\s*["'`][ \t]*["'`])*\s*\]/g,
    (match: string, index: number) => {
      const key = source.slice(index, index + match.length);
      if (!/^\[\s*["'`]\w*["'`](?:\s*\+\s*["'`]\w*["'`])*\s*\]$/.test(key))
        return match;
      return (
        "." +
        key.replace(/\W/g, "") +
        "\n".repeat(lineOf(match, match.length) - 1)
      );
    },
  );
}

interface MissingImport {
  readonly file: string;
  readonly specifier: string;
  readonly chain: readonly string[];
}

interface NonliteralImport {
  readonly file: string;
  readonly chain: readonly string[];
}

interface Closure {
  readonly files: ReadonlyMap<string, SourceFile>;
  readonly chains: ReadonlyMap<string, readonly string[]>;
  readonly missing: readonly MissingImport[];
  readonly nonliteral: readonly NonliteralImport[];
}

const lineOf = (text: string, index: number): number =>
  text.slice(0, index).split("\n").length;

function resolveRelative(
  from: string,
  specifier: string,
  paths: ReadonlySet<string>,
): string | undefined {
  const base = posix.normalize(posix.join(posix.dirname(from), specifier));
  const candidates = [base];
  if (!/\.[^/]+$/.test(base)) {
    for (const extension of EXTENSIONS) candidates.push(`${base}${extension}`);
    for (const extension of EXTENSIONS)
      candidates.push(`${base}/index${extension}`);
  }
  return candidates.find((candidate) => paths.has(candidate));
}

function closureOf(
  files: readonly SourceFile[],
  roots: readonly string[],
): Closure {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const paths = new Set(files.map((file) => file.path));
  const chains = new Map<string, readonly string[]>();
  const missing: MissingImport[] = [];
  const nonliteral: NonliteralImport[] = [];
  const visit = (path: string, chain: readonly string[]): void => {
    if (chains.has(path)) return;
    chains.set(path, chain);
    const file = byPath.get(path);
    if (file === undefined) return;
    for (const specifier of importsOf(file, () => {
      nonliteral.push({ file: path, chain });
    })) {
      if (!specifier.startsWith(".")) continue;
      const base = posix.normalize(posix.join(posix.dirname(path), specifier));
      if (base === "src" || base.startsWith("src/")) continue;
      const target = resolveRelative(path, specifier, paths);
      if (target === undefined) missing.push({ file: path, specifier, chain });
      else visit(target, [...chain, target]);
    }
  };
  for (const root of [...roots].sort()) visit(root, [root]);
  return { files: byPath, chains, missing, nonliteral };
}

function forbiddenBoundary(path: string): string | undefined {
  if (path === "cloud/src/project.ts")
    return "the Cloudflare Durable Object adapter";
  if (path === "cloud/src/worker.ts") return "the Cloudflare Worker entry";
  if (path.startsWith("cloud/src/adapters/")) return "a Cloudflare adapter";
  if (path.startsWith("cloud/src/auth/")) return "a Cloudflare auth module";
  return undefined;
}

function externalSpecifier(specifier: string): string | undefined {
  if (specifier.startsWith(".")) return undefined;
  if (specifier.startsWith("cloudflare:"))
    return `cloudflare runtime specifier "${specifier}"`;
  const bare = specifier.replace(/^node:/, "");
  if (BUILTINS.has(bare.split("/")[0] ?? bare)) return undefined;
  return `bare package specifier "${specifier}"`;
}

function findV3RuntimeNeutralViolations(
  files: readonly SourceFile[],
  roots: readonly string[],
): Violation[] {
  const closure = closureOf(files, roots);
  const violations: Violation[] = [];
  const report = (
    file: string,
    message: string,
    chain: readonly string[],
    line?: number,
  ): void => {
    violations.push({
      rule: RULE,
      file,
      ...(line === undefined ? {} : { line }),
      message: `${message}; chain: ${chain.join(" -> ")}`,
    });
  };
  for (const item of closure.missing)
    report(
      item.file,
      `cannot resolve relative import "${item.specifier}" needed to prove the v3 engine closure`,
      item.chain,
    );
  for (const item of closure.nonliteral)
    report(
      item.file,
      "uses a nonliteral import or require, so the v3 engine closure cannot be proven",
      item.chain,
    );
  for (const [path, chain] of [...closure.chains].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const file = closure.files.get(path);
    if (file === undefined) continue;
    const boundary = forbiddenBoundary(path);
    if (boundary !== undefined)
      report(
        path,
        `rule 2: ${path} is ${boundary} and cannot be in the v3 engine closure`,
        chain,
      );
    for (const specifier of importsOf(file)) {
      const external = externalSpecifier(specifier);
      if (external !== undefined)
        report(
          path,
          `rule 1: ${path} imports ${external}; only relative imports are allowed in cloud v3 engine modules`,
          chain,
        );
    }
    const code = runtimeCode(file.text);
    for (const match of code.matchAll(TOKEN_PATTERN))
      report(
        path,
        `rule 3: ${path} contains runtime token "${match[0]}"; keep Cloudflare runtime APIs outside the v3 engine`,
        chain,
        lineOf(code, match.index ?? 0),
      );
  }
  return violations;
}

const sources = (entries: Record<string, string>): SourceFile[] =>
  Object.entries(entries).map(([path, text]) => ({ path, text }));

test("cloud v3 engine modules stay runtime-neutral through their transitive closure", () => {
  const paths = listRepoFiles();
  const files = readRepoFiles(paths.filter((path) => CODE_FILE.test(path)));
  const roots = paths.filter((path) => V3_ROOT.test(path));
  expect(roots.length).toBeGreaterThan(0);
  expect(format(findV3RuntimeNeutralViolations(files, roots))).toEqual([]);
}, 30_000);

test("the v3 engine reaches storage only through the structural DurableStorage port, whose module imports only src/ports types", () => {
  const paths = listRepoFiles();
  const files = readRepoFiles(paths.filter((path) => CODE_FILE.test(path)));
  const roots = paths.filter((path) => V3_ROOT.test(path));
  const closure = closureOf(files, roots);
  expect(closure.chains.has("cloud/src/store.ts")).toBe(true);
  const port = files.find((file) => file.path === "cloud/src/store.ts")!;
  expect([...importsOf(port, () => {})]).toEqual(["../../src/ports/store.ts"]);
}, 30_000);

for (const [name, specifier] of [
  ["a cloudflare specifier", "cloudflare:workers"],
  ["a bare package specifier", "left-pad"],
] as const) {
  test(`rule 1 refuses ${name} and names the v3 chain`, () => {
    const found = findV3RuntimeNeutralViolations(
      sources({
        "cloud/src/v3-alpha.ts": `import "${specifier}";\n`,
      }),
      ["cloud/src/v3-alpha.ts"],
    );
    expect(found).toHaveLength(1);
    expect(found[0]?.file).toBe("cloud/src/v3-alpha.ts");
    expect(found[0]?.message).toContain("rule 1");
    expect(found[0]?.message).toContain(specifier);
    expect(found[0]?.message).toContain("chain: cloud/src/v3-alpha.ts");
  }, 30_000);
}

test("rule 1 names the full chain to a transitive external import", () => {
  const found = findV3RuntimeNeutralViolations(
    sources({
      "cloud/src/v3-alpha.ts": 'import { value } from "./engine.ts";\n',
      "cloud/src/engine.ts":
        'import left from "left-pad";\nexport const value = left;\n',
    }),
    ["cloud/src/v3-alpha.ts"],
  );
  expect(found).toHaveLength(1);
  expect(found[0]?.message).toContain(
    "chain: cloud/src/v3-alpha.ts -> cloud/src/engine.ts",
  );
}, 30_000);

for (const [path, specifier] of [
  ["cloud/src/project.ts", "./project.ts"],
  ["cloud/src/worker.ts", "./worker.ts"],
  ["cloud/src/adapters/oauth/index.ts", "./adapters/oauth/index.ts"],
  ["cloud/src/auth/device.ts", "./auth/device.ts"],
] as const) {
  test(`rule 2 refuses ${path} in the v3 closure`, () => {
    const found = findV3RuntimeNeutralViolations(
      sources({
        "cloud/src/v3-alpha.ts": `import type { X } from "${specifier}";\n`,
        [path]: "export type X = unknown;\n",
      }),
      ["cloud/src/v3-alpha.ts"],
    );
    expect(found).toHaveLength(1);
    expect(found[0]?.file).toBe(path);
    expect(found[0]?.message).toContain("rule 2");
    expect(found[0]?.message).toContain(path);
    expect(found[0]?.message).toContain(
      `chain: cloud/src/v3-alpha.ts -> ${path}`,
    );
  }, 30_000);
}

for (const [token, text] of [
  ["DurableObject", "class CloudObject extends DurableObject {}\n"],
  ["DurableObjectState", "let state: DurableObjectState;\n"],
  ["WebSocketPair", "const pair = new WebSocketPair();\n"],
  ["acceptWebSocket", "acceptWebSocket(socket);\n"],
  ["ctx.storage", "const storage = ctx.storage;\n"],
  ["state.storage", "const storage = state.storage;\n"],
  [".setAlarm(", "state.setAlarm(1);\n"],
] as const) {
  test(`rule 3 refuses ${token} in cloud source`, () => {
    const found = findV3RuntimeNeutralViolations(
      sources({ "cloud/src/v3-alpha.ts": text }),
      ["cloud/src/v3-alpha.ts"],
    );
    expect(found).toHaveLength(1);
    expect(found[0]?.file).toBe("cloud/src/v3-alpha.ts");
    expect(found[0]?.message).toContain("rule 3");
    expect(found[0]?.message).toContain(token);
    expect(found[0]?.message).toContain("chain: cloud/src/v3-alpha.ts");
  }, 30_000);
}

test("the closure follows value, type-only and re-export edges", () => {
  const found = findV3RuntimeNeutralViolations(
    sources({
      "cloud/src/v3-alpha.ts":
        'import { value } from "./value.ts";\nimport type { T } from "./type.ts";\nexport * from "./reexport.ts";\n',
      "cloud/src/value.ts":
        'import left from "left-pad";\nexport const value = left;\n',
      "cloud/src/type.ts":
        'import type { X } from "./project.ts";\nexport type T = X;\n',
      "cloud/src/project.ts": "export type X = unknown;\n",
      "cloud/src/reexport.ts": 'export { tokened } from "./token.ts";\n',
      "cloud/src/token.ts": "export const tokened = new WebSocketPair();\n",
    }),
    ["cloud/src/v3-alpha.ts"],
  );
  const messages = format(found);
  expect(
    messages.some(
      (line) =>
        line.includes("rule 1") &&
        line.includes("cloud/src/v3-alpha.ts -> cloud/src/value.ts"),
    ),
  ).toBe(true);
  expect(
    messages.some(
      (line) =>
        line.includes("rule 2") &&
        line.includes(
          "cloud/src/v3-alpha.ts -> cloud/src/type.ts -> cloud/src/project.ts",
        ),
    ),
  ).toBe(true);
  expect(
    messages.some(
      (line) =>
        line.includes("rule 3") &&
        line.includes(
          "cloud/src/v3-alpha.ts -> cloud/src/reexport.ts -> cloud/src/token.ts",
        ),
    ),
  ).toBe(true);
}, 30_000);

test("portable node built-ins and dependency-guarded src imports are not rule 1 violations", () => {
  const found = findV3RuntimeNeutralViolations(
    sources({
      "cloud/src/v3-alpha.ts":
        'import { createHash } from "node:crypto";\nimport { value } from "../../src/core/value.ts";\nexport const digest = createHash;\nexport const other = value;\n',
      "src/core/value.ts":
        'import yaml from "yaml";\nexport const value = yaml;\n',
    }),
    ["cloud/src/v3-alpha.ts"],
  );
  expect(found).toEqual([]);
}, 30_000);

for (const text of [
  "let storage: DurableObjectStorage",
  'globalThis["WebSocketPair"]',
  'globalThis["WebSocket" + "Pair"]',
  'globalThis?.["WebSocketPair"]',
  'ctx["stor" + "age"]',
  "ctx . storage",
  "ctx\n.storage",
  "const { storage } = ctx",
  "ctx.waitUntil(work)",
  "env.BUCKET.put(key, value)",
  "caches.default",
  "x.setAlarm(1)",
  "x.setAlarm?.(1)",
]) {
  test(`rule 3 catches ${text}`, () => {
    const path = "cloud/src/v3-alpha.ts";
    const found = findV3RuntimeNeutralViolations(sources({ [path]: text }), [
      path,
    ]);
    expect(found[0]?.message).toContain("rule 3");
  }, 30_000);
}

test("rule 3 accepts unrelated identifiers and strings", () => {
  const path = "cloud/src/v3-alpha.ts";
  expect(
    findV3RuntimeNeutralViolations(
      sources({
        [path]:
          'const names = ["WebSocketPair"]; const pick = () => { return ["caches"]; }; const MyDurableObjectish = state.storageBytes; const example = "ctx.storage";',
      }),
      [path],
    ),
  ).toEqual([]);
}, 30_000);

test("rules 1 and 3 follow helpers outside cloud/src", () => {
  const path = "cloud/src/v3-alpha.ts";
  const found = findV3RuntimeNeutralViolations(
    sources({
      [path]: 'import "../../shared/helper.ts";',
      "shared/helper.ts": 'import "left-pad"; new WebSocketPair();',
    }),
    [path],
  );
  expect(found.map(({ message }) => message.split(":")[0])).toEqual([
    "rule 1",
    "rule 3",
  ]);
}, 30_000);

for (const path of ["cloud/src/v3-alpha.mts", "cloud/src/v3/lib/engine.ts"]) {
  test(`the engine includes ${path}`, () => {
    expect(V3_ROOT.test(path)).toBe(true);
  }, 30_000);
}
