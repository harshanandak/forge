import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gitExecutable } from "../../tools/git-executable.ts";
import { changedTestGroups } from "../../tools/test-changed.ts";
import {
  preflightBranch,
  preflightSteps,
  runSteps,
} from "../../tools/workflows/pr-preflight.ts";

test("an undeclared error code fails preflight even with an unrelated filter", () => {
  const cwd = mkdtempSync(join(tmpdir(), "forge-preflight-"));
  try {
    mkdirSync(join(cwd, "src"));
    writeFileSync(
      join(cwd, "src/example.ts"),
      'fail("UNDECLARED_PREFLIGHT_CODE");',
    );
    const lines: string[] = [];
    const status = runSteps(
      preflightSteps(["--filter", "unrelated"], undefined),
      ({ args }) => {
        const file = "test/contract/error-retry.test.ts";
        if (!args.includes(file)) return 0;
        const result = spawnSync(
          process.execPath,
          args.map((arg) => (arg === file ? resolve(file) : arg)),
          { cwd, encoding: "utf8", windowsHide: true },
        );
        expect(result.stderr).toContain(
          "src/example.ts UNDECLARED_PREFLIGHT_CODE",
        );
        return result.status;
      },
      (line) => lines.push(line),
    );
    expect(status).toBe(1);
    expect(lines).toContain("preflight FAIL: error codes; do not push");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30_000);

test("preflight from tools runs the root plan at the repository root", () => {
  const output = execFileSync(
    process.execPath,
    [
      "-e",
      `
    import { preflightSteps, runSteps } from "./workflows/pr-preflight.ts";
    runSteps(preflightSteps(["--affected"], undefined), ({args}, cwd) => {
      console.log(JSON.stringify([cwd ?? process.cwd(), args]));
      return 0;
    }, () => {});
  `,
    ],
    { cwd: resolve("tools"), encoding: "utf8", timeout: 10000 },
  );
  expect(output.trim().split("\n")).toEqual(
    preflightSteps(["--affected"], undefined).map(({ args }) =>
      JSON.stringify([resolve("."), args]),
    ),
  );
}, 30000);

test("affected team-boundary runs once across scans and serial tests", () => {
  const cwd = mkdtempSync(join(tmpdir(), "forge-serial-"));
  try {
    const file = "test/structure/team-boundary.integration.test.ts";
    mkdirSync(join(cwd, "test/structure"), { recursive: true });
    const run = (exe: string, args: string[]) =>
      execFileSync(exe, args, {
        cwd,
        encoding: "utf8",
        timeout: 10000,
        stdio: "pipe",
      });
    const git = gitExecutable();
    run(git, ["init", "-q"]);
    run(git, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.org",
      "commit",
      "--allow-empty",
      "-qm",
      "base",
    ]);
    writeFileSync(
      join(cwd, file),
      'import { test } from "bun:test"; test("team", () => console.log("ran-team"), 1000);',
    );
    const other = "test/tools/cli-speed.integration.test.ts";
    mkdirSync(join(cwd, "test/tools"));
    writeFileSync(
      join(cwd, other),
      'import { test } from "bun:test"; test("other", () => console.log("ran-other"), 1000);',
    );
    run(git, ["add", file, other]);
    const [scans, affected] = preflightSteps(["--affected"], undefined).slice(
      -2,
    );
    const serial = changedTestGroups("HEAD")[1];
    expect(serial).toContain(file);
    expect(run(process.execPath, [...serial])).toContain("ran-team");
    const output =
      run(process.execPath, scans!.args) +
      run(process.execPath, [...serial, ...affected!.args.slice(2)]);
    expect(output).toContain("ran-other");
    expect(output.match(/ran-team/g)).toHaveLength(1);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);

function lookup(upstream: string, expected: string, forks: boolean[]) {
  return preflightBranch((command, args) => {
    if (command === "gh") {
      expect(args[args.indexOf("--head") + 1]).toBe(expected);
      expect(args[args.indexOf("--json") + 1]).toContain("isCrossRepository");
      expect(Number(args[args.indexOf("--limit") + 1])).toBeGreaterThan(2);
    } else if (!args.includes("--show-current")) {
      expect(args).toContain("--format=%(upstream:remoteref)");
      expect(args.at(-1)).toBe("local");
    }
    const stdout =
      command === "gh"
        ? JSON.stringify(
            forks.map((isCrossRepository) => ({
              isCrossRepository,
              baseRefName: isCrossRepository ? "wrong" : "stack",
            })),
          )
        : args.includes("--show-current")
          ? "local"
          : upstream;
    return { stdout, status: 0, pid: 1, output: [], stderr: "", signal: null };
  });
}
test("preflight uses the tracked branch and ignores forks before checking uniqueness", () => {
  expect(
    lookup("refs/heads/topic/remote", "topic/remote", [true, true, false]),
  ).toBe("stack");
}, 10000);
test("preflight uses local names without tracking and defaults to main without a matching PR", () => {
  expect(lookup("", "local", [false])).toBe("stack");
  expect(lookup("", "local", [true])).toBe("main");
  expect(lookup("", "local", [])).toBe("main");
  expect(() => lookup("", "local", [false, true, false])).toThrow("unique");
}, 10000);
