import { beforeAll, expect, test } from "bun:test";
import {
  findPlatformViolations,
  isPureFile,
  maskSource,
  NODE_MODULES,
} from "./lib/platform.ts";
import { format, listRepoFiles, readRepoFiles } from "./lib/repo.ts";

test("core, contract and ports import no platform module and read no ambient process state", async () => {
  const files = readRepoFiles(
    listRepoFiles().filter(
      (path) => isPureFile(path) || path === "src/registration.ts",
    ),
  );
  expect(format(await findPlatformViolations(files))).toEqual([]);
}, 30_000);

const planted = (text: string, path = "src/core/catalog/capture.ts") => [
  { path, text },
];

const denied: readonly (readonly [string, string])[] = [
  ["static import", 'import { readFileSync } from "fs";\n'],
  ["node: prefix", 'import { join } from "node:path";\n'],
  ["fs/promises", 'import { readFile } from "fs/promises";\n'],
  ["node:fs/promises", 'import * as fs from "node:fs/promises";\n'],
  ["side-effect import", 'import "node:os";\n'],
  ["re-export", 'export { spawn } from "node:child_process";\n'],
  ["type-only import", 'import type { Stats } from "node:fs";\n'],
  [
    "multi-line import",
    'import {\n  hostname,\n  tmpdir,\n} from "node:os";\n',
  ],
  ["dynamic import", 'const fs = await import("node:fs");\n'],
  ["dynamic import with options", 'await import("node:net", { with: {} });\n'],
  ["require", 'const { cwd } = require("process");\n'],
  ["computed dynamic import", "await import(name);\n"],
  ["bun:sqlite", 'import { Database } from "bun:sqlite";\n'],
  ["bun:test in shipped code", 'import { test } from "bun:test";\n'],
  ["the bun module", 'import { file } from "bun";\n'],
  ["url file helper", 'import { fileURLToPath } from "node:url";\n'],
  ["worker_threads", 'import { Worker } from "node:worker_threads";\n'],
  ["http", 'import http from "http";\n'],
  ["https", 'import https from "node:https";\n'],
  ["net", 'import { connect } from "net";\n'],
  ["process as a module", 'import process from "node:process";\n'],
  ["an unlisted built-in", 'import { gzipSync } from "node:zlib";\n'],
  ["process.cwd()", "const here = process.cwd();\n"],
  ["process.env", "const home = process.env.HOME;\n"],
  ["optional process.env", "const home = process?.env?.HOME;\n"],
  ["process.env inside a template", "const s = `${process.env.HOME}/x`;\n"],
  ["getBuiltinModule", 'process.getBuiltinModule("fs");\n'],
  ["Bun global", 'const text = await Bun.file("a").text();\n'],
];

test("the guard covers core, contract and ports alike", async () => {
  const text = 'import { readFileSync } from "node:fs";\n';
  for (const path of [
    "src/core/config/files.ts",
    "src/contract/a.ts",
    "src/ports/b.ts",
  ]) {
    expect(
      (await findPlatformViolations(planted(text, path))).map((v) => v.file),
    ).toEqual([path]);
  }
}, 30_000);

test("a violation names the rule, file, line and the port to use", async () => {
  const [violation] = await findPlatformViolations(
    planted('const a = 1;\nimport { join } from "node:path";\n'),
  );
  expect(format(violation ? [violation] : [])[0]).toContain(
    "[platform-boundary] src/core/catalog/capture.ts:2",
  );
  expect(violation?.message).toContain("src/ports");
}, 30_000);

const allowed: readonly (readonly [string, string])[] = [
  ["node:crypto hashing", 'import { createHash } from "node:crypto";\n'],
  ["crypto without a prefix", 'import { createHash } from "crypto";\n'],
  ["node:util", 'import { format, type InspectOptions } from "node:util";\n'],
  ["node:events", 'import { EventEmitter } from "node:events";\n'],
  ["node:buffer", 'import { Buffer } from "node:buffer";\n'],
  ["relative imports", 'import { x } from "./process.ts";\n'],
  [
    "a port type",
    'import type { ProcessResult } from "../ports/process.ts";\n',
  ],
  [
    "a local value named process",
    "function run(process: Runner) { return process.run(); }\n",
  ],
  ["the global URL", 'const u = new URL("file:///a");\n'],
  ["other process members' names", "const processed = env.cwd;\n"],
  [
    "a denied name in a comment",
    '// import fs from "node:fs"; process.cwd()\n',
  ],
  [
    "a denied name in a block comment",
    '/* import fs from "node:fs";\n process.env */\nexport const a = 1;\n',
  ],
  ["a denied name in a string", 'const doc = "process.env and Bun.file";\n'],
  [
    "a denied name in template text",
    "const doc = `use process.cwd() or Bun.file`;\n",
  ],
  [
    "an apostrophe inside a template",
    "const s = `it's ${1 + 1} ok`;\nexport const b = 1;\n",
  ],
];

const pairs: [string, string, string][] = [
  [
    "crypto key type",
    'import { KeyObject } from "crypto"',
    'import type { KeyObject } from "crypto"',
  ],
  ["quoted regex", "const r = /'/; process.env;", "const r = /'process.env/;"],
  [
    "global crypto",
    "globalThis.crypto.randomUUID()",
    "port.crypto.randomUUID()",
  ],
  [
    "crypto namespace",
    'import * as c from "crypto"',
    'import { createHash as hash } from "crypto"',
  ],
  [
    "crypto default",
    'import c from "node:crypto"',
    'import { timingSafeEqual } from "node:crypto"',
  ],
  [
    "crypto wildcard",
    'export * from "crypto"',
    'export { createHash } from "crypto"',
  ],
  ["crypto require", 'require("crypto")', 'require("./crypto")'],
  ["crypto dynamic", 'import("node:crypto")', 'import("./crypto")'],
  [
    "crypto re-export alias",
    'export { randomUUID as createHash } from "crypto"',
    'export { createHash as digest } from "crypto"',
  ],
  ["computed require", "require(name)", 'require("./local")'],
  ["loader", "createRequire(url)", '"createRequire(url)"'],
];
for (const name of ["randomUUID", "randomBytes", "getRandomValues"]) {
  pairs.push([
    name,
    `import { createHash, ${name} as x } from "node:crypto"`,
    `import { ${name} as x } from "./port"`,
  ]);
}
for (const name of ["process", "Bun"]) {
  const key = name === "process" ? "env" : "file";
  for (const form of [
    `X["${key}"]`,
    `const { ${key} } = X`,
    "const p = X",
    "globalThis.X",
    "const { X: value } = globalThis",
    'globalThis["X"]',
  ]) {
    pairs.push([
      form.replace("X", name),
      form.replace("X", name),
      form.replace("X", "local"),
    ]);
  }
}
for (const prefix of ["", "node:"]) {
  for (const form of [
    'import x from "X"',
    'require("X")',
    'import("X")',
    'export * from "X"',
    'import x = require("X")',
    'type T = import("X").Stats',
    "import(`X`)",
  ]) {
    pairs.push([
      form.replace("X", prefix + "fs"),
      form.replace("X", prefix + "fs"),
      form.replace("X", "./fs"),
    ]);
  }
}
const cases = [
  ...denied.map(([name, text]) => ({ name, text, banned: true })),
  ...allowed.map(([name, text]) => ({ name, text, banned: false })),
  ...pairs.flatMap(([name, bad, good]) => [
    { name, text: bad, banned: true },
    { name, text: good, banned: false },
  ]),
];
const fixtures = cases.map(({ text }, i) => ({
  path: `src/core/case-${i}.ts`,
  text,
}));
let rejected: Set<string>;
beforeAll(async () => {
  rejected = new Set(
    (await findPlatformViolations(fixtures)).map((v) => v.file),
  );
}, 30_000);
for (const [i, { name, banned }] of cases.entries()) {
  test(`the guard ${banned ? "rejects" : "allows"} ${name} in core (${i})`, () => {
    expect(rejected.has(fixtures[i]?.path ?? "")).toBe(banned);
  }, 30_000);
}

test("the guard reads code after an apostrophe in template text", async () => {
  const text = "const s = `it's ${1} done`;\nconst home = process.env.HOME;\n";
  expect(
    (await findPlatformViolations(planted(text))).map((v) => v.line),
  ).toEqual([2]);
}, 30_000);

test("the guard leaves adapters, tests, tools and blocks alone", async () => {
  const text =
    'import { readFileSync } from "node:fs";\nimport { Database } from "bun:sqlite";\nconst here = process.cwd();\n';
  for (const path of [
    "src/adapters/state-fs/a.ts",
    "src/blocks/project/a.ts",
    "src/assembly/a.ts",
    "bin/forge.ts",
    "test/core/a.test.ts",
    "test/structure/a.ts",
    "tools/a.ts",
    "src/core/catalog/capture.test.ts",
  ]) {
    expect(await findPlatformViolations(planted(text, path))).toEqual([]);
  }
}, 30_000);

test("every table entry gives a reason and the denied core modules are listed", () => {
  for (const [name, rule] of NODE_MODULES) {
    expect(rule.reason.length, name).toBeGreaterThan(0);
  }
  for (const name of [
    "fs",
    "path",
    "os",
    "child_process",
    "worker_threads",
    "net",
    "http",
    "https",
    "process",
    "url",
  ]) {
    expect(NODE_MODULES.get(name)?.allowed, name).toBe(false);
  }
}, 30_000);

test("masking keeps line numbers and blanks only comments and string contents", () => {
  const text = 'a /* x\ny */ "p" // c\n`t${b}`';
  expect(maskSource(text, false).split("\n")).toHaveLength(3);
  expect(maskSource(text, false)).toContain('"p"');
  expect(maskSource(text, true)).not.toContain("p");
  expect(maskSource(text, true)).toContain("${b}");
}, 30_000);

test("src starts no worker threads because store locks are kept per thread", () => {
  const files = readRepoFiles(
    listRepoFiles().filter((path) => /^src\/.*\.[cm]?[jt]s$/.test(path)),
  );
  expect(
    files
      .filter(({ text }) =>
        /["'](?:node:)?worker_threads["']|\bnew\s+Worker\s*\(/.test(text),
      )
      .map(({ path }) => path),
  ).toEqual([]);
}, 30_000);

test("pure modules cannot reach the platform through block registration", async () => {
  const files = planted(
    'import { requireCheck } from "../../registration.ts";',
  );
  const violations = await findPlatformViolations([
    ...files,
    {
      path: "src/registration.ts",
      text: readRepoFiles(["test/structure/fixtures/registration.txt"])[0]!
        .text,
    },
  ]);
  expect(violations.map((v) => v.message)).toContain(
    "block registration loads ./blocks/check/host.ts through node:module",
  );
}, 5000);
