import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { blockPackageProblems } from "../../tools/check-block-package.ts";

type Operations = Readonly<Record<string, object>>;
const example = resolve(import.meta.dirname, "../../examples/hello-block");
const work: string[] = [];
afterEach(() => {
  for (const folder of work.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

function fixture(change: (block: string) => void = () => undefined): string[] {
  const folder = mkdtempSync(join(tmpdir(), "forge-block-fixture-"));
  work.push(folder);
  const block = join(folder, "block");
  cpSync(example, block, { recursive: true });
  writeFileSync(join(folder, "outside.cjs"), "module.exports = 1;\n");
  change(block);
  return blockPackageProblems(block);
}
const edit = (block: string, file: string, patch: object): void => {
  const path = join(block, file);
  const value = JSON.parse(readFileSync(path, "utf8")) as object;
  writeFileSync(path, JSON.stringify({ ...value, ...patch }));
};
const prepend = (block: string, code: string): void => {
  const path = join(block, "index.cjs");
  writeFileSync(path, code + "\n" + readFileSync(path, "utf8"));
};

test("the example block is a complete package", () => {
  expect(fixture()).toEqual([]);
}, 30_000);

test("a comment, a string or an own name that says require is not an import", () => {
  expect(
    fixture((block) =>
      prepend(
        block,
        '// require("a")\nconst text = "require(b)"; const own = { require: 1 }; own.require;',
      ),
    ),
  ).toEqual([]);
}, 30_000);

test("text, a template or a pattern that says import( is not an import", () => {
  expect(
    fixture((block) =>
      prepend(
        block,
        'const a = "import("; const b = `import(${1})`; const c = /import\\(x\\)/; const d = "import(\\"yaml\\")";',
      ),
    ),
  ).toEqual([]);
}, 30_000);

test("the command prints no absolute path of the block or its parent folders", () => {
  const folder = mkdtempSync(join(tmpdir(), "forge block fixture-"));
  work.push(folder);
  const { status, stderr, stdout } = spawnSync(
    process.execPath,
    [
      resolve(import.meta.dirname, "../../tools/check-block-package.ts"),
      folder,
    ],
    { encoding: "utf8", windowsHide: true, timeout: 20_000 },
  );
  expect(status).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toContain("[block]");
  for (const path of [folder, realpathSync.native(folder), tmpdir()])
    for (const spelling of [path, path.replaceAll("\\", "/")])
      expect(stderr).not.toContain(spelling);
}, 30_000);

for (const [name, code, shown] of [
  ["a file outside the folder", 'require("../outside.cjs");', "../outside.cjs"],
  ["a package that is not bundled", 'require("yaml");', "yaml"],
  ["a Node module", 'require("node:fs");', "node:fs"],
  ["a package.json alias", 'require("#outside");', "#outside"],
  ["a renamed require", 'const load = require; load("yaml");', "a computed"],
  ["a computed require", "require(String(1));", "a computed name"],
  ["a computed dynamic import", "() => import(String(1));", "a computed name"],
  [
    "a computed dynamic import inside a template",
    "() => `${import(String(1))}`;",
    "a computed name",
  ],
  ["a literal dynamic import", '() => import("yaml");', "yaml"],
] as const)
  test(`an entry that imports ${name} is refused`, () => {
    const problems = fixture((block) => prepend(block, code));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`index.cjs imports ${shown}`);
  }, 30_000);

test("an external program may use Node's own modules but no other import", () => {
  const problems = fixture((block) => {
    const path = join(block, "forge.block.json");
    const { entry, authorAbi, operations, ...shared } = JSON.parse(
      readFileSync(path, "utf8"),
    ) as { entry: string; authorAbi: string; operations: Operations };
    expect(authorAbi).toBe("forge.author/v2");
    writeFileSync(
      path,
      JSON.stringify({
        ...shared,
        profile: "external-process/v1",
        external: {
          protocol: "mcp-stdio",
          program: entry,
          tools: { "hello.say": "say" },
        },
        operations: {
          "hello.say": {
            ...operations["hello.say"],
            effects: ["external:process"],
          },
        },
      }),
    );
    prepend(block, 'require("node:readline"); require("fs"); require("yaml");');
  });
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("index.cjs imports yaml");
}, 30_000);

test("an entry that leaves the folder through a second file is refused at the first step", () => {
  const problems = fixture((block) => {
    prepend(block, 'require("./step.cjs");');
    writeFileSync(join(block, "step.cjs"), 'require("../outside.cjs");\n');
  });
  expect(problems.join()).toContain("index.cjs imports ./step.cjs");
}, 30_000);

test("an entry that is a symlink out of the folder is refused", () => {
  const problems = fixture((block) => {
    renameSync(join(block, "index.cjs"), join(block, "../entry.cjs"));
    symlinkSync("../entry.cjs", join(block, "index.cjs"));
  });
  expect(problems.join()).toContain("is outside its block folder");
}, 30_000);

for (const file of ["index.cjs", "input.schema.json", "docs.json"])
  test(`a package without ${file} is refused`, () => {
    const { files } = JSON.parse(
      readFileSync(join(example, "package.json"), "utf8"),
    ) as { files: string[] };
    expect(
      fixture((block) =>
        edit(block, "package.json", {
          files: files.filter((name) => name !== file),
        }),
      ),
    ).toEqual([
      `${file} is named by forge.block.json but is not in the package; list it in "files"`,
    ]);
  }, 30_000);

test("a version that differs from the manifest is refused", () => {
  expect(
    fixture((block) => edit(block, "package.json", { version: "1.0.1" })),
  ).toEqual(["package.json has version 1.0.1 but forge.block.json has 1.0.0"]);
}, 30_000);

test("install scripts are refused in the block and in a package bundled with it", () => {
  const scripts = { postinstall: "node index.cjs" };
  expect(
    fixture((block) => {
      const nested = join(block, "node_modules/nested");
      mkdirSync(nested, { recursive: true });
      writeFileSync(
        join(nested, "package.json"),
        JSON.stringify({ name: "nested", version: "1.0.0", scripts }),
      );
      edit(block, "package.json", {
        scripts,
        dependencies: { nested: "1.0.0" },
        bundleDependencies: ["nested"],
      });
    }).toSorted(),
  ).toEqual([
    "node_modules/nested/package.json has the install script postinstall; remove it",
    "package.json has the install script postinstall; remove it",
  ]);
}, 30_000);

test("a native build that npm would run on install is refused", () => {
  const problems = fixture((block) => {
    writeFileSync(join(block, "binding.gyp"), "{}");
    edit(block, "package.json", { files: ["*"] });
  });
  expect(problems.join()).toContain("binding.gyp");
}, 30_000);

const makePublishable = (
  block: string,
  id = "southbrick/hello",
  name = "@southbrick/forge-block-hello",
  pkgPatch: Record<string, unknown> = {},
): void => {
  edit(block, "forge.block.json", { id });
  const path = join(block, "package.json");
  const current = JSON.parse(readFileSync(path, "utf8")) as Record<
    string,
    unknown
  >;
  delete current.private;
  writeFileSync(
    path,
    JSON.stringify({
      ...current,
      name,
      publishConfig: { access: "public", provenance: true },
      license: "MIT",
      repository: {
        type: "git",
        url: "git+https://github.com/harshanandak/forge.git",
        directory: "blocks/hello",
      },
      ...pkgPatch,
    }),
  );
};

test("a block that is not private is refused", () => {
  expect(
    fixture((block) => edit(block, "package.json", { private: false })),
  ).toEqual([
    'package.json must set "private": true, or remove "private" and declare name, publishConfig, license and repository to make it publishable',
  ]);
}, 30_000);

test("a publishable block passes for official and third-party ids", () => {
  expect(fixture((block) => makePublishable(block))).toEqual([]);
  expect(
    fixture((block) =>
      makePublishable(block, "example.org/hello", "@example.org/hello"),
    ),
  ).toEqual([]);
}, 30_000);

test("a publishable block with private set to false or null is refused", () => {
  for (const value of [false, null, "true"]) {
    const problems = fixture((block) =>
      makePublishable(
        block,
        "southbrick/hello",
        "@southbrick/forge-block-hello",
        {
          private: value,
        },
      ),
    );
    expect(problems).toEqual([
      'package.json must set "private": true, or remove "private" and declare name, publishConfig, license and repository to make it publishable',
    ]);
  }
}, 30_000);

test("a publishable block whose name does not match its block id is refused", () => {
  expect(
    fixture((block) =>
      makePublishable(block, "southbrick/hello", "@southbrick/hello"),
    ),
  ).toEqual([
    'package.json must use the name @southbrick/forge-block-hello for block southbrick/hello; change "name" to "@southbrick/forge-block-hello"',
  ]);
  expect(
    fixture((block) =>
      makePublishable(block, "example.org/hello", "@example/hello-block"),
    ),
  ).toEqual([
    'package.json must use the name @example.org/hello for block example.org/hello; change "name" to "@example.org/hello"',
  ]);
}, 30_000);

for (const [label, publishConfig] of [
  ["missing", undefined],
  ["restricted access", { access: "restricted", provenance: true }],
  ["missing provenance", { access: "public" }],
  ["false provenance", { access: "public", provenance: false }],
] as const)
  test(`a publishable block with ${label} publishConfig is refused`, () => {
    expect(
      fixture((block) =>
        makePublishable(
          block,
          "southbrick/hello",
          "@southbrick/forge-block-hello",
          { publishConfig },
        ),
      ),
    ).toEqual([
      'package.json must set "publishConfig": {"access": "public", "provenance": true} to be publishable',
    ]);
  }, 30_000);

for (const [label, license] of [
  ["missing", undefined],
  ["blank", "   "],
] as const)
  test(`a publishable block with ${label} license is refused`, () => {
    expect(
      fixture((block) =>
        makePublishable(
          block,
          "southbrick/hello",
          "@southbrick/forge-block-hello",
          { license },
        ),
      ),
    ).toEqual([
      'package.json must set a non-empty "license" (such as "MIT") to be publishable',
    ]);
  }, 30_000);

for (const [label, repository] of [
  ["missing", undefined],
  ["string shorthand", "git+https://github.com/harshanandak/forge.git"],
  [
    "missing type",
    {
      url: "git+https://github.com/harshanandak/forge.git",
      directory: "blocks/hello",
    },
  ],
  ["missing url", { type: "git", directory: "blocks/hello" }],
  [
    "missing directory",
    { type: "git", url: "git+https://github.com/harshanandak/forge.git" },
  ],
  [
    "parent directory",
    {
      type: "git",
      url: "git+https://github.com/harshanandak/forge.git",
      directory: "../hello",
    },
  ],
  [
    "absolute directory",
    {
      type: "git",
      url: "git+https://github.com/harshanandak/forge.git",
      directory: "/blocks/hello",
    },
  ],
  [
    "backslash directory",
    {
      type: "git",
      url: "git+https://github.com/harshanandak/forge.git",
      directory: "blocks\\hello",
    },
  ],
] as const)
  test(`a publishable block with ${label} repository is refused`, () => {
    expect(
      fixture((block) =>
        makePublishable(
          block,
          "southbrick/hello",
          "@southbrick/forge-block-hello",
          { repository },
        ),
      ),
    ).toEqual([
      'package.json must set "repository" with non-empty "type", "url", and a relative "directory" folder to be publishable',
    ]);
  }, 30_000);

test("a publishable block refuses install scripts", () => {
  expect(
    fixture((block) =>
      makePublishable(
        block,
        "southbrick/hello",
        "@southbrick/forge-block-hello",
        { scripts: { postinstall: "node index.cjs" } },
      ),
    ),
  ).toEqual(["package.json has the install script postinstall; remove it"]);
}, 30_000);

test("a publishable block refuses a native build", () => {
  expect(
    fixture((block) => {
      writeFileSync(join(block, "binding.gyp"), "{}");
      makePublishable(
        block,
        "southbrick/hello",
        "@southbrick/forge-block-hello",
        { files: ["*"] },
      );
    }).join(),
  ).toContain("binding.gyp");
}, 30_000);

test("a publishable block refuses an unbundled import", () => {
  expect(
    fixture((block) => {
      makePublishable(block);
      prepend(block, 'require("yaml");');
    }),
  ).toEqual([
    "index.cjs imports yaml; an installed block runs as one file, so bundle it into index.cjs",
  ]);
}, 30_000);

test("a publishable block refuses a manifest file missing from files", () => {
  const { files } = JSON.parse(
    readFileSync(join(example, "package.json"), "utf8"),
  ) as { files: string[] };
  expect(
    fixture((block) =>
      makePublishable(
        block,
        "southbrick/hello",
        "@southbrick/forge-block-hello",
        { files: files.filter((name) => name !== "docs.json") },
      ),
    ),
  ).toEqual([
    'docs.json is named by forge.block.json but is not in the package; list it in "files"',
  ]);
}, 30_000);

test("a publishable block refuses a version that differs from the manifest", () => {
  expect(
    fixture((block) =>
      makePublishable(
        block,
        "southbrick/hello",
        "@southbrick/forge-block-hello",
        { version: "1.0.1" },
      ),
    ),
  ).toEqual(["package.json has version 1.0.1 but forge.block.json has 1.0.0"]);
}, 30_000);

test("a publishable block refuses a foreign scope", () => {
  expect(
    fixture((block) => makePublishable(block, "forge/hello", "@forge/hello")),
  ).toEqual([
    "package.json has the name @forge/hello, but another company owns @forge/ on npm; use @southbrick/forge-block-hello",
  ]);
}, 30_000);

test("a package name in the npm scope of another company is refused", () => {
  const forge = { id: "forge/hello" };
  const refused = fixture((block) => {
    edit(block, "forge.block.json", forge);
    edit(block, "package.json", { name: "@forge/hello" });
  });
  expect(refused).toHaveLength(1);
  expect(refused[0]).toContain("use @southbrick/forge-block-hello");
  const missing = fixture((block) => {
    edit(block, "forge.block.json", forge);
    rmSync(join(block, "package.json"));
  });
  expect(missing.join()).toContain('"name":"@southbrick/forge-block-hello"');
}, 30_000);

test("a block of ours without a package.json is told our package name", () => {
  const missing = fixture((block) => {
    edit(block, "forge.block.json", { id: "southbrick/hello" });
    rmSync(join(block, "package.json"));
  });
  expect(missing.join()).toContain('"name":"@southbrick/forge-block-hello"');
}, 30_000);

test("a block without a package.json is refused with one to add", () => {
  const [problem, ...more] = fixture((block) =>
    rmSync(join(block, "package.json")),
  );
  expect(more).toEqual([]);
  expect(problem).toContain("package.json is missing");
  expect(problem).toContain('"version":"1.0.0","private":true,"files":[');
}, 30_000);
