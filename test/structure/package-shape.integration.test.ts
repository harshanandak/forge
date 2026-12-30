import { expect, test } from "bun:test";
import {
  findNonErasableSyntax,
  findPackageShapeViolations,
} from "./lib/package-shape.ts";
import {
  CODE_FILE,
  format,
  listRepoFiles,
  readJson,
  readRepoFiles,
} from "./lib/repo.ts";

const good = {
  type: "module",
  engines: { node: "^24.15.0 || >=26" },
  packageManager: "bun@1.4.4",
  bin: { forge: "dist/bin/forge.js" },
  scripts: {
    check: "bun check",
    lint: "bun tools/bun-builtin.ts lint --type-aware",
    fmt: "bun tools/bun-builtin.ts fmt --check",
    test: "bun test --timeout 30000",
  },
  devDependencies: { typescript: "7.0.2" },
};
const goodTsconfig = {
  compilerOptions: {
    strict: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    verbatimModuleSyntax: true,
    erasableSyntaxOnly: true,
    rewriteRelativeImportExtensions: true,
    module: "nodenext",
  },
};

test("package.json and tsconfig keep the agreed shape", () => {
  expect(readJson("package.json")).toHaveProperty(
    "packageManager",
    "bun@1.4.4",
  );
  const found = findPackageShapeViolations(
    readJson("package.json"),
    readJson("tsconfig.json"),
  );
  expect(format(found)).toEqual([]);
}, 30_000);

test("the package includes the borrowed skills' license notice", () => {
  const pkg = readJson("package.json") as { files: string[] };
  expect(pkg.files).toContain("CREDITS");
}, 30_000);

test("sources use only syntax Node can strip", async () => {
  const paths = listRepoFiles().filter(
    (p) => CODE_FILE.test(p) && !p.startsWith("test/structure/"),
  );
  const files = readRepoFiles(paths);
  expect(format(await findNonErasableSyntax(files))).toEqual([]);
}, 30_000);

test("the guard accepts the agreed shape", () => {
  expect(findPackageShapeViolations(good, goodTsconfig)).toEqual([]);
}, 30_000);

test("the guard rejects install scripts, forbidden fields, retired packages and interim layers", () => {
  const bad = (patch: object): number =>
    findPackageShapeViolations({ ...good, ...patch }, goodTsconfig).length;
  expect(bad({ scripts: { ...good.scripts, postinstall: "x" } })).toBe(1);
  expect(bad({ scripts: { ...good.scripts, prepare: "x" } })).toBe(1);
  expect(bad({ peerDependencies: { a: "1" } })).toBe(1);
  expect(bad({ bundledDependencies: ["a"] })).toBe(1);
  expect(bad({ devDependencies: { eslint: "9.0.0" } })).toBe(1);
  expect(bad({ dependencies: { "cross-spawn": "7.0.0" } })).toBe(1);
  expect(bad({ scripts: { ...good.scripts, lint: "eslint ." } })).toBe(1);
  expect(bad({ scripts: { ...good.scripts, test: "bun test" } })).toBe(1);
  expect(
    bad({ scripts: { ...good.scripts, "test:unit": "bun test --parallel" } }),
  ).toBe(1);
  expect(
    bad({
      scripts: {
        ...good.scripts,
        test: "bun run test:unit",
        "test:unit": "bun test --timeout 30000",
      },
    }),
  ).toBe(0);
  expect(bad({ type: "commonjs" })).toBe(1);
}, 30_000);

test("the guard rejects scripts that can hide a failed check", () => {
  const bad = (script: string, command: string): number =>
    findPackageShapeViolations(
      { ...good, scripts: { ...good.scripts, [script]: command } },
      goodTsconfig,
    ).length;
  expect(bad("check", "bun check || true")).toBeGreaterThan(0);
  expect(bad("check", "bun check || :")).toBeGreaterThan(0);
  expect(bad("check", "bun check; exit 0")).toBeGreaterThan(0);
  expect(bad("check", "bun check | cat")).toBeGreaterThan(0);
  expect(bad("check", "bun check &")).toBeGreaterThan(0);
  expect(bad("check", "bun checkout")).toBeGreaterThan(0);
  expect(
    bad("lint", "bun tools/bun-builtin.ts lint --type-aware || true"),
  ).toBeGreaterThan(0);
  expect(
    bad("fmt", "bun tools/bun-builtin.ts fmt --check; true"),
  ).toBeGreaterThan(0);
  expect(bad("test", "bun test --timeout 30000 || true")).toBeGreaterThan(0);
  expect(
    bad("test", "bun test --timeout 30000 --passWithNoTests"),
  ).toBeGreaterThan(0);
  expect(bad("test", "bun test --timeout 30000 && bun test")).toBe(0);
}, 30_000);

test("the guard rejects loosened compiler options and non-erasable syntax", async () => {
  const options = {
    ...goodTsconfig.compilerOptions,
    strict: false,
    erasableSyntaxOnly: false,
  };
  expect(
    findPackageShapeViolations(good, { compilerOptions: options }),
  ).toHaveLength(2);
  expect(
    await findNonErasableSyntax([
      { path: "a.ts", text: "export enum Color { Red }\n" },
    ]),
  ).toHaveLength(1);
  expect(
    await findNonErasableSyntax([
      { path: "a.ts", text: "namespace N { export const a = 1; }\n" },
    ]),
  ).toHaveLength(1);
  expect(
    await findNonErasableSyntax([
      { path: "a.ts", text: "class A { constructor(private x: number) {} }\n" },
    ]),
  ).toHaveLength(1);
  expect(
    await findNonErasableSyntax([
      { path: "a.ts", text: "@sealed\nclass A {}\n" },
    ]),
  ).toHaveLength(1);
  const fine =
    "export type Color = 'red';\nclass A { constructor(x: number) {} }\n";
  expect(await findNonErasableSyntax([{ path: "a.ts", text: fine }])).toEqual(
    [],
  );
}, 30_000);

test("only constructor parameter modifiers create parameter properties", async () => {
  const rejected = [
    "public x",
    "private x",
    "protected x",
    "readonly x",
    "override x",
    "@inject() readonly x",
    "\nprivate readonly x",
    "a = fn(1, 2), public override readonly x",
  ];
  const accepted = [
    "entries: readonly Entry[]",
    "fn: (items: readonly Entry[]) => void",
    "x = [] as readonly Entry[]",
    "x = 'private value'",
    "readonly: number",
  ];
  const files = [...rejected, ...accepted].map((params, i) => ({
    path: i + ".ts",
    text: `class A { constructor(${params}) {} }`,
  }));
  const violations = await findNonErasableSyntax(files);
  expect(
    violations
      .filter((v) => v.message.includes("parameter property"))
      .map((v) => v.file)
      .sort(),
  ).toEqual(rejected.map((_, i) => i + ".ts"));
}, 30000);
