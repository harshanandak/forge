import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { subsystemGraphs } from "../../tools/ci/change-scope.ts";
import { subsystemScope } from "../../tools/ci/subsystem-scope.ts";

test("the Git selector skips core-only code and follows shared imports across deletes and renames", () => {
  const cwd = mkdtempSync(join(tmpdir(), "forge-subsystem-scope-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", timeout: 5_000 }).trim();
  const write = (path: string, data: string) => {
    const file = join(cwd, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
  };
  const commit = (message: string) => {
    git("add", ".");
    git("commit", "-m", message);
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          paths: { "@shared/*": ["./src/ports/*", "./src/fallback/*"] },
        },
      }),
    );
    write("cloud/worker.ts", 'export { value } from "./bridge.js";');
    write("cloud/bridge.ts", 'export { value } from "@shared/value.ts";');
    write("hub/main.ts", "export {};");
    write("team/main.ts", "export {};");
    write("src/core/main.ts", 'export { value } from "../ports/value.ts";');
    write("src/core/standalone.ts", "export const standalone = 1;");
    write("src/ports/value.ts", "export const value = 1;");
    write("src/fallback/value.ts", "export const value = 0;");
    write("test/core/standalone.test.ts", "export {};");
    write("docs/guide.md", "old");
    const initial = commit("base");
    const all = ["true", "true", "true"];
    const none = ["false", "false", "false"];
    const cloud = ["true", "false", "false"];
    const cloudAndHub = ["true", "true", "false"];
    for (const [name, change, expected] of [
      [
        "core-only",
        () => write("src/core/standalone.ts", "export const standalone = 2;"),
        none,
      ],
      [
        "shared port",
        () => write("src/ports/value.ts", "export const value = 2;"),
        cloud,
      ],
      [
        "core test-only",
        () =>
          write("test/core/standalone.test.ts", "export const changed = 1;"),
        none,
      ],
      ["docs", () => write("docs/guide.md", "new"), none],
      ["cloud root", () => write("cloud/README.md", "new"), cloud],
      ["deleted import", () => rmSync(join(cwd, "src/ports/value.ts")), cloud],
      [
        "rename out of cloud reach",
        () => git("mv", "src/ports/value.ts", "src/core/moved.ts"),
        cloud,
      ],
      [
        "rename into hub",
        () => git("mv", "src/ports/value.ts", "hub/value.ts"),
        cloudAndHub,
      ],
      [
        "unresolved import",
        () => write("cloud/bridge.ts", 'import "./missing.ts";'),
        all,
      ],
      [
        "computed production import",
        () => write("hub/main.ts", "import(process.argv[2]);"),
        all,
      ],
      ["unknown file", () => write("data.bin", "new"), all],
      ["package manifest", () => write("cloud/package.json", "{}"), all],
      ["lockfile", () => write("cloud/bun.lock", "{}"), all],
      ["compiler config", () => write("tsconfig.other.json", "{}"), all],
      ["workflow", () => write(".github/workflows/other.yml", "new"), all],
      ["CI code", () => write("tools/ci/other.ts", "export {};"), all],
    ] as const) {
      git("reset", "--hard", initial);
      change();
      const head = commit(name);
      const lines = execFileSync(
        process.execPath,
        [resolve("tools/ci/change-scope.ts")],
        {
          cwd,
          env: {
            ...process.env,
            EVENT: "pull_request",
            BASE_SHA: initial,
            HEAD_SHA: head,
            CI_BUILD_SHA: head,
            COMMENT_GUARD_PATHS: "tools/ci",
          },
          encoding: "utf8",
          timeout: 8_000,
        },
      )
        .trim()
        .split("\n");
      expect(
        ["cloud", "hub", "team"].map((key) =>
          lines
            .find((line) => line.startsWith(key + "="))
            ?.slice(key.length + 1),
        ),
        name,
      ).toEqual(expected);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30_000);

test.each([
  [
    "createRequire alias",
    "hub/main.ts",
    'import { createRequire } from "node:module"; const load = createRequire(import.meta.url); export const value = load("../src/core/value.cjs").value;',
  ],
  [
    "computed subsystem test",
    "hub/test/dynamic.test.ts",
    'await import("../../src/core/" + process.env.TARGET + ".cjs");',
  ],
])(
  "unchanged %s keeps all subsystem checks selected",
  async (_name, loader, source) => {
    const cwd = mkdtempSync(join(tmpdir(), "forge-subsystem-loader-"));
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        timeout: 5_000,
      }).trim();
    try {
      git("init", "-b", "main");
      git("config", "user.name", "Test");
      git("config", "user.email", "test@example.com");
      for (const [path, content] of [
        [loader, source],
        ["src/core/value.cjs", "exports.value = 1;"],
      ] as const) {
        mkdirSync(dirname(join(cwd, path)), { recursive: true });
        writeFileSync(join(cwd, path), content);
      }
      git("add", ".");
      git("commit", "-m", "base");
      const base = git("rev-parse", "HEAD");
      writeFileSync(join(cwd, "src/core/value.cjs"), "exports.value = 2;");
      git("commit", "-am", "change core");
      const head = git("rev-parse", "HEAD");
      expect(
        subsystemScope(
          ["src/core/value.cjs"],
          await subsystemGraphs([base, head], cwd),
        ),
      ).toEqual({
        cloud: true,
        hub: true,
        team: true,
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  10_000,
);

test("the real Forge graph skips a core-only module and selects cloud for the shared store port", async () => {
  const cwd = process.cwd();
  const ref = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd,
    encoding: "utf8",
    timeout: 5_000,
  }).trim();
  const graphs = await subsystemGraphs([ref], cwd);
  expect(
    subsystemScope(["src/adapters/package-manager/index.ts"], graphs),
  ).toEqual({
    cloud: false,
    hub: false,
    team: false,
  });
  expect(subsystemScope(["src/ports/store.ts"], graphs)).toEqual({
    cloud: true,
    hub: false,
    team: false,
  });
  expect(subsystemScope(["src/ports/identity.ts"], graphs)).toEqual({
    cloud: true,
    hub: false,
    team: true,
  });
}, 15_000);
