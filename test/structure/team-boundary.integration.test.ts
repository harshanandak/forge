import { registrationEntries } from "../../tools/ci/registration.ts";
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { removeQuietly } from "../spawn-budget.ts";
import { scanAdapters } from "./lib/adapters.ts";
import { findDependencyViolations, type PackageJson } from "./lib/imports.ts";
import { maskSource } from "./lib/platform.ts";
import {
  CODE_FILE,
  copyRepoFiles,
  format,
  isTestFile,
  listRepoFiles,
  readJson,
  readRepoFiles,
  repoRoot,
  type SourceFile,
} from "./lib/repo.ts";

const fixtures = readJson(
  "test/structure/fixtures/team-imports.json",
) as Record<string, string>;
const pkg = readJson("package.json") as PackageJson;
const paths = listRepoFiles();
const { manifests } = scanAdapters(paths);
const boundary = (
  files: readonly SourceFile[],
  config: PackageJson = pkg,
  entries?: string[],
) =>
  findDependencyViolations(files, config, manifests, entries).filter(
    (violation) => violation.rule === "team-boundary",
  );
const fixture = (name: string): string => {
  const text = fixtures[name];
  if (text === undefined) throw new Error(`missing fixture: ${name}`);
  return text;
};

for (const name of [
  "literal getBuiltinModule",
  "globalThis getBuiltinModule",
  "destructured getBuiltinModule",
  "aliased getBuiltinModule",
  "plain template getBuiltinModule",
]) {
  test(`the dependency guard enforces SQLite ownership for ${name}`, () => {
    const path = "src/blocks/load.ts";
    const text = fixture(name);
    expect(
      format(findDependencyViolations([{ path, text }], pkg, manifests)),
    ).toEqual([
      `[dependency-boundary] ${path} imports "node:sqlite": only src/adapters/store-sqlite/ may use this built-in`,
    ]);
  }, 30_000);
}

for (const name of [
  "getBuiltinModule variable",
  "getBuiltinModule substituted template",
  "getBuiltinModule concatenation",
  "getBuiltinModule spread",
  "getBuiltinModule optional call",
  "getBuiltinModule bracket access",
  "getBuiltinModule escaped identifier",
  "getBuiltinModule code point identifier",
  "getBuiltinModule escaped bracket string",
  "getBuiltinModule code point bracket string",
  "parenthesized escaped bracket string",
  "escaped destructuring key",
  "getBuiltinModule call forwarding",
  "getBuiltinModule apply forwarding",
  "getBuiltinModule assignment alias",
  "getBuiltinModule multiple destructured properties",
  "getBuiltinModule unrelated function",
]) {
  test(`the team boundary refuses ${name}`, () => {
    const path = "src/blocks/load.ts";
    expect(format(boundary([{ path, text: fixture(name) }]))).toEqual([
      `[team-boundary] ${path} getBuiltinModule with a computed name can hide a dependency; use a string literal`,
    ]);
  }, 30_000);
}

test("the team boundary ignores getBuiltinModule in comments and strings", () => {
  const path = "src/blocks/load.ts";
  expect(
    boundary([{ path, text: fixture("getBuiltinModule examples") }]),
  ).toEqual([]);
}, 30_000);

const declarations = readJson(
  "test/structure/fixtures/team-declarations.json",
) as {
  configs: Record<string, unknown>;
  compilerAliases: Record<string, unknown>;
  manifests: { name: string; path: string; value: unknown }[];
};
const compilerConfigs = (
  root: string,
  files: readonly string[],
): SourceFile[] => {
  const found = new Map<string, SourceFile>();
  const visit = (path: string): void => {
    if (found.has(path)) return;
    const file = readRepoFiles([path], root)[0];
    if (!file) throw new Error(`Cannot read compiler config ${path}`);
    found.set(path, file);
    const config = JSON.parse(maskSource(file.text, false)) as {
      extends?: string | string[];
    };
    for (const base of [config.extends ?? []].flat()) {
      // Refuse package-style bases instead of resolving unscanned package configs.
      if (!base.startsWith("."))
        throw new Error(
          `Compiler config ${path} must extend a local relative path`,
        );
      let target = posix.normalize(
        posix.join(posix.dirname(path), base.replaceAll("\\", "/")),
      );
      if (!existsSync(join(root, target))) target += ".json";
      if (!/\.jsonc?$/.test(target))
        throw new Error(`Unsupported compiler config ${target}`);
      visit(target);
    }
  };
  for (const path of files.filter((path) =>
    /(?:^|\/)tsconfig[^/]*\.json$/.test(path),
  ))
    visit(path);
  return [...found.values()];
};

test("public code refuses an import from the team build output", () => {
  const path = "src/assembly/compose.ts";
  expect(
    boundary([{ path, text: fixture("team build import") }]).map((v) => v.file),
  ).toEqual([path]);
}, 30_000);

for (const [path, config] of Object.entries(declarations.compilerAliases)) {
  test(`${path} refuses a paths alias into the team build output`, () => {
    expect(
      boundary([{ path, text: JSON.stringify(config) }]).map((v) => v.file),
    ).toEqual([path]);
  }, 30_000);
}

test("the real scan includes sources from every public root", () => {
  const sources = readRepoFiles(paths.filter((path) => CODE_FILE.test(path)));
  expect(sources.length).toBeGreaterThan(0);
  for (const root of ["src/", "bin/", "cloud/src/"])
    expect(
      sources.filter((file) => file.path.startsWith(root)).length,
    ).toBeGreaterThan(0);
}, 30_000);

test("compiler discovery follows differently named bases into team aliases", () => {
  const scratch = mkdtempSync(join(tmpdir(), "forge-config-chain-"));
  try {
    for (const [path, config] of Object.entries(declarations.configs)) {
      mkdirSync(join(scratch, posix.dirname(path)), { recursive: true });
      writeFileSync(join(scratch, path), JSON.stringify(config));
    }
    const found = compilerConfigs(scratch, Object.keys(declarations.configs));
    expect(boundary(found).map((v) => v.file)).toEqual([
      "config/base.json",
      "config/options.json",
    ]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, 30_000);

const discovery = readJson(
  "test/structure/fixtures/team-config-discovery.json",
) as {
  local: {
    name: string;
    configs: Record<string, unknown>;
    discovered: string[];
    refusals: string[];
  }[];
  package: Record<string, unknown>;
};

for (const { name, configs, discovered, refusals } of discovery.local) {
  test(`compiler discovery scans every base once through an ${name}`, () => {
    const scratch = mkdtempSync(join(tmpdir(), "forge-config-discovery-"));
    try {
      for (const [path, config] of Object.entries(configs)) {
        mkdirSync(join(scratch, posix.dirname(path)), { recursive: true });
        writeFileSync(join(scratch, path), JSON.stringify(config));
      }
      const found = compilerConfigs(scratch, ["tsconfig.json"]);
      expect(found.map((file) => file.path)).toEqual(discovered);
      expect(boundary(found).map((violation) => violation.file)).toEqual(
        refusals,
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);
}

test("compiler discovery refuses package-style extends even when the package exists", () => {
  const scratch = mkdtempSync(join(tmpdir(), "forge-config-package-"));
  try {
    for (const [path, config] of Object.entries(discovery.package)) {
      mkdirSync(join(scratch, posix.dirname(path)), { recursive: true });
      writeFileSync(join(scratch, path), JSON.stringify(config));
    }
    expect(() => compilerConfigs(scratch, ["tsconfig.json"])).toThrow(
      "Compiler config tsconfig.json must extend a local relative path",
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, 30_000);

for (const [path, name] of [
  ["src/assembly/view.tsx", "TSX side-effect import"],
  ["src/assembly/view.jsx", "JSX side-effect import"],
] as const) {
  test(`${path} refuses side-effect imports alongside JSX`, () => {
    expect(
      boundary([{ path, text: fixture(name) }]).map((v) => v.file),
    ).toEqual([path]);
  }, 30_000);
}

for (const path of ["src/assembly/view.tsx", "src/assembly/view.jsx"]) {
  test(`${path} accepts public JSX`, () => {
    expect(boundary([{ path, text: fixture("public JSX") }])).toEqual([]);
  }, 30_000);
  test(`${path} fails closed on a parse error`, () => {
    expect(() => boundary([{ path, text: fixture("parse failure") }])).toThrow(
      path,
    );
  }, 30_000);
}

for (const name of [
  "shebang side-effect import",
  "BOM shebang side-effect import",
]) {
  test(`public code refuses ${name}`, () => {
    expect(
      boundary([{ path: "bin/forge.ts", text: fixture(name) }]).map(
        (v) => v.file,
      ),
    ).toEqual(["bin/forge.ts"]);
  }, 30_000);
}

for (const { name, path, value } of declarations.manifests) {
  test(`shipped JSON refuses a team ${name}`, () => {
    const found = boundary([{ path, text: JSON.stringify(value) }]);
    expect(found.map((v) => v.file)).toEqual([path]);
    expect(found[0]?.message).toContain("team/");
  }, 30_000);
}

test("shipped JSON allows public paths, prose and external schema URLs", () => {
  expect(
    boundary([
      {
        path: "package.json",
        text: JSON.stringify({
          exports: "./dist/src/index.js",
          bin: "./dist/bin/forge.js",
          files: ["dist", "templates"],
        }),
      },
      {
        path: "src/adapters/sample/adapter.json",
        text: JSON.stringify({
          entry: "./teamwork.js",
          description: "Ask the team/ owner",
        }),
      },
      {
        path: "schemas/public.json",
        text: JSON.stringify({
          $schema: "https://example.com/team/schema.json",
          $ref: "#/$defs/team",
          $defs: { team: { description: "team/ is removable" } },
        }),
      },
    ]),
  ).toEqual([]);
}, 30_000);

test("the real shipped JSON declarations do not depend on team", () => {
  const manifests = paths.filter(
    (path) =>
      path === "package.json" ||
      /^(?:src|bin|cloud|schemas|templates|examples)\/.*\.json$/.test(path),
  );
  expect(manifests.length).toBeGreaterThan(0);
  expect(boundary(readRepoFiles(manifests))).toEqual([]);
}, 30_000);

test("the real public tree has no dependency on team", async () => {
  const files = readRepoFiles(paths.filter((path) => CODE_FILE.test(path)));
  const file = files.find((f) => f.path === registrationPath);
  expect(
    format(
      boundary(files, pkg, file && (await registrationEntries(file.text))),
    ),
  ).toEqual([]);
}, 30_000);

for (const path of [
  "src/assembly/compose.ts",
  "src/blocks/sample/entry.cts",
  "bin/forge.ts",
  "cloud/src/worker.ts",
  "templates/delivery/load.mjs",
  "tools/build-assets.ts",
  "examples/hello-block/index.ts",
]) {
  for (const name of [
    "static import",
    "type-only import",
    "star re-export",
    "named re-export",
    "literal dynamic import",
    "literal require",
  ]) {
    test(`${path} refuses ${name} into team`, () => {
      const target = posix.relative(posix.dirname(path), "team/secret.ts");
      const text = fixture(name).replace("../../team/secret.ts", target);
      const found = boundary([{ path, text }]);
      expect(found.map((violation) => violation.file)).toEqual([path]);
      expect(found[0]?.message).toContain("team/");
    }, 30_000);
  }
}

for (const path of [
  "src/assembly/compose.ts",
  "bin/forge.ts",
  "cloud/src/worker.ts",
  "templates/delivery/load.mjs",
]) {
  for (const name of [
    "nonliteral import",
    "nonliteral require",
    "computed template import",
  ]) {
    test(`${path} refuses ${name} at composition`, () => {
      expect(
        boundary([{ path, text: fixture(name) }]).map((v) => v.file),
      ).toEqual([path]);
    }, 30_000);
  }
}

test("a public barrel cannot conceal its bridge into team", () => {
  const files = [
    { path: "src/assembly/compose.ts", text: fixture("barrel entry") },
    { path: "src/assembly/bridge.ts", text: fixture("barrel bridge") },
    { path: "team/secret.ts", text: "export const secret = 1;" },
  ];
  expect(boundary(files).map((v) => v.file)).toContain(
    "src/assembly/bridge.ts",
  );
}, 30_000);

for (const name of ["package imports alias", "package exports alias"]) {
  test(`team cannot be reached through a ${name}`, () => {
    const config = {
      ...pkg,
      imports: { "#private/*": { default: "./team/*.ts" } },
      exports: { "./private/*": { import: "./team/*.ts" } },
    };
    expect(
      boundary(
        [{ path: "src/assembly/compose.ts", text: fixture(name) }],
        config,
      ).map((v) => v.file),
    ).toEqual(["src/assembly/compose.ts"]);
  }, 30_000);
}

test("team may import open code and public lookalikes are allowed", () => {
  expect(
    boundary([
      { path: "team/compose.ts", text: "export * from '../src/index.ts';" },
      {
        path: "src/assembly/compose.ts",
        text: "export * from './teamwork.ts';",
      },
      {
        path: "src/assembly/load.ts",
        text: '// import(path);\nconst example = "require(path)";',
      },
      { path: "test/team/example.ts", text: fixture("static import") },
    ]),
  ).toEqual([]);
}, 30_000);

for (const name of [
  "Windows case",
  "Windows backslash",
  "createRequire alias",
  "triple-slash reference",
  "test-named bridge",
  "test-folder bridge",
  "test declaration bridge",
]) {
  test(`public code refuses ${name}`, () => {
    expect(
      boundary([{ path: "bin/forge.cjs", text: fixture(name) }]),
    ).not.toEqual([]);
  }, 30_000);
}
for (const path of [
  "src/core/load.ts",
  "src/blocks/sample/load.ts",
  "src/adapters/new-loader/index.ts",
  "cloud/src/load.ts",
]) {
  for (const name of [
    "nonliteral import",
    "nonliteral require",
    "computed template import",
    "template import",
    "createRequire alias",
  ]) {
    test(`${path} refuses ${name} outside composition`, () => {
      expect(boundary([{ path, text: fixture(name) }])).not.toEqual([]);
    }, 30_000);
  }
}
test("public compiler configurations reject root and extended paths into team", () => {
  expect(boundary(compilerConfigs(repoRoot, paths))).toEqual([]);
  for (const [path, target] of [
    ["tsconfig.json", "./team/*"],
    ["config/base.json", "../Team/*"],
    ["tsconfig.build.json", ".\\TEAM\\*"],
  ] as const) {
    const text = JSON.stringify({
      compilerOptions: { baseUrl: ".", paths: { private: [target] } },
    });
    expect(boundary([{ path, text }])).toHaveLength(1);
  }
}, 30_000);
const COMPILER_TIMEOUT_MS = 10_000;
const slash = (path: string): string => path.replaceAll("\\", "/");

function runCompilerStep(
  label: string,
  executable: string,
  args: string[],
  cwd: string,
  expected: "success" | "failure" = "success",
): { stdout: string; output: string } {
  const result = spawnSync(executable, args, {
    cwd,
    encoding: "utf8",
    timeout: COMPILER_TIMEOUT_MS,
    windowsHide: true,
  });
  const stdout = result.stdout ?? "";
  const output = stdout + (result.stderr ?? "");
  if (
    result.error ||
    result.status === null ||
    result.signal ||
    (expected === "success" ? result.status !== 0 : result.status === 0)
  ) {
    const code = result.error && "code" in result.error && result.error.code;
    const reason =
      code === "ETIMEDOUT"
        ? `timed out after ${COMPILER_TIMEOUT_MS} ms`
        : typeof code === "string"
          ? code
          : `exit status ${result.status}`;
    const diagnostic = slash(output)
      .replaceAll(slash(cwd), "[compiler directory]")
      .replaceAll(slash(repoRoot), "[checkout]");
    throw new Error(
      `${label}: ${reason} (signal ${result.signal ?? "none"})${diagnostic ? `\n${diagnostic}` : ""}`,
    );
  }
  return { stdout, output };
}

test("public sources compile in a copy with team removed and emit no team files", () => {
  const scratch = mkdtempSync(join(tmpdir(), "forge-public-"));
  const checkCloud = process.env.CI_CLOUD !== "false";
  let passed = false;
  try {
    // Generated compiler inputs are ignored by Git but required by this compile smoke.
    const generated = readdirSync(join(repoRoot, "src/generated"), {
      recursive: true,
      encoding: "utf8",
    })
      .map((path) => `src/generated/${slash(path)}`)
      .filter((path) => statSync(join(repoRoot, path)).isFile());
    copyRepoFiles(
      [...paths, ...generated].filter(
        (path) =>
          !/^(?:team|test)\//i.test(path) &&
          (CODE_FILE.test(path) || /\.jsonc?$/.test(path)),
      ),
      scratch,
    );
    symlinkSync(
      join(repoRoot, "node_modules"),
      join(scratch, "node_modules"),
      "junction",
    );
    if (checkCloud)
      symlinkSync(
        join(repoRoot, "cloud/node_modules"),
        join(scratch, "cloud/node_modules"),
        "junction",
      );
    const node = Bun.which("node");
    if (node === null)
      throw new Error(
        "Node is required to locate the native TypeScript executable",
      );
    const { stdout: compiler } = runCompilerStep(
      "Locate native TypeScript executable",
      node,
      ["--input-type=module", "--eval", fixture("compiler executable")],
      repoRoot,
    );
    const publicProject = [
      "-p",
      "tsconfig.build.json",
      "--sourceMap",
      "false",
      "--declarationMap",
      "false",
      "--incremental",
      "--tsBuildInfoFile",
      "public.tsbuildinfo",
    ];
    expect(existsSync(join(scratch, "team"))).toBe(false);
    const started = performance.now();
    runCompilerStep("Compile public sources", compiler, publicProject, scratch);
    console.info(
      `Public sources compiled in ${Math.round(performance.now() - started)} ms`,
    );
    if (checkCloud) {
      const { files } = JSON.parse(
        runCompilerStep(
          "Resolve cloud compiler inputs",
          compiler,
          ["-p", "tsconfig.json", "--showConfig"],
          scratch,
        ).stdout,
      ) as { files: string[] };
      writeFileSync(
        join(scratch, "tsconfig.cloud.json"),
        JSON.stringify({
          extends: "./tsconfig.json",
          compilerOptions: { noEmit: false, outDir: "./dist", rootDir: "." },
          files: files.filter(
            (path) =>
              slash(path).replace(/^\.\//, "").startsWith("cloud/src/") &&
              !isTestFile(slash(path)),
          ),
          include: [],
        }),
      );
      runCompilerStep(
        "Compile cloud sources",
        compiler,
        ["-p", "tsconfig.cloud.json"],
        scratch,
      );
    }
    const output = readdirSync(join(scratch, "dist"), {
      recursive: true,
      encoding: "utf8",
    }).map(slash);
    expect(output).toContain("src/index.js");
    expect(output).toContain("src/index.d.ts");
    if (checkCloud) expect(output).toContain("cloud/src/worker.js");
    expect(output.filter((path) => /(?:^|\/)team(?:\/|$)/i.test(path))).toEqual(
      [],
    );
    writeFileSync(
      join(scratch, "src/team-removal-probe.ts"),
      "/// <reference path='../team/private.d.ts' />\n",
    );
    const { output: broken } = runCompilerStep(
      "Compile missing-team probe",
      compiler,
      [...publicProject, "--noEmit"],
      scratch,
      "failure",
    );
    expect(slash(broken)).toContain("team/private.d.ts");
    console.info(
      "team-removal probe executed: compiler refused team/private.d.ts",
    );
    passed = true;
  } finally {
    if (passed) rmSync(scratch, { recursive: true, force: true });
    else removeQuietly(scratch);
  }
}, 30_000);

const registrationPath = "src/registration.ts";
const registrationSource = readRepoFiles([
  "test/structure/fixtures/registration.txt",
])[0]!.text;
const entry = '"./blocks/check/host.ts", import.meta.url';
const host = { path: "src/blocks/check/host.ts", text: "" };
async function registered(text: string) {
  return boundary(
    [{ path: registrationPath, text }, host],
    pkg,
    await registrationEntries(text),
  );
}

test("the inventoried block loader accepts existing literal entries", async () => {
  expect(await registered(registrationSource)).toEqual([]);
}, 5000);

for (const [name, text] of Object.entries({
  computed: registrationSource.replace(entry, "path, import.meta.url"),
  base: registrationSource.replace(entry, '"./blocks/check/host.ts", base'),
  traversal: registrationSource.replace(
    entry,
    '"./blocks/check/../check/host.ts", import.meta.url',
  ),
  missing: registrationSource.replace(
    entry,
    '"./blocks/check/missing.ts", import.meta.url',
  ),
  factory: registrationSource + "const other = createRequire(import.meta.url);",
  loader: registrationSource + "load(path);",
  redirect: registrationSource.replace("load(resolved)", "load(path)"),
  team: registrationSource.replace(
    entry,
    '"../team/private.ts", import.meta.url',
  ),
})) {
  test(
    "registration refuses " + name,
    async () => {
      expect(
        (await registered(text)).some(({ message }) =>
          message.includes("registration"),
        ),
      ).toBe(true);
    },
    5000,
  );
}

test("a registered entry cannot import removable team code", async () => {
  const files = [
    { path: registrationPath, text: registrationSource },
    { ...host, text: 'import "../../../team/private.ts";' },
  ];
  expect(
    boundary(files, pkg, await registrationEntries(registrationSource)).map(
      (violation) => violation.file,
    ),
  ).toEqual([host.path]);
}, 5000);
